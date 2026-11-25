import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock, rotateMock, transportMock, baseNoResponse } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  rotateMock: vi.fn(),
  // 由测试设置 factory：每次调用返回**新** Response（body 只能读一次）；
  // null 表示 transport 不可用（执行器会合成 503）。默认走 proxyAwareFetch。
  transportMock: { factory: null },
  // 让 BaseExecutor.prototype.execute 返回无 response，精确触发 executeInner
  // 的 first no_response 分支（真实 fetch 桩无法隔离这条路径）。
  baseNoResponse: { enabled: false },
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: fetchMock,
  clearProxyDispatchers: vi.fn(),
  default: fetchMock,
}));

vi.mock("../../open-sse/utils/asipRotate.js", () => ({
  rotateEgress: rotateMock,
  asipRotationEnabled: () => true,
  asipEgressForPort: async () => ({ egress: null, since: null }),
  currentAsipEgress: () => null,
  currentAsipEgressSince: () => null,
}));

// 关掉 Bun sidecar：否则请求会走真实 sidecar 打到公网，结果不可控。
// 返回 null 即「该 transport 不可用」，执行器自动回落到 proxyAwareFetch。
vi.mock("../../open-sse/utils/opencodeTransport.js", () => ({
  bumpTransportGeneration: vi.fn(),
  resetTransport: vi.fn(),
  resolveHeaderTimeoutMs: () => 10000,
  fetchViaTransport: async () => (transportMock.factory ? transportMock.factory() : null),
}));

import {
  OpenCodeExecutor,
  egressSendCtxOf,
  egressSendErrorReason,
  emitEgressEvent,
} from "../../open-sse/executors/opencode.js";

// 用 spy 让 super.execute 在开关打开时返回一个无 response 的结果，
// 从而精确走 executeInner 的 first no_response 分支。
import { BaseExecutor } from "../../open-sse/executors/base.js";
const _origBaseExec = BaseExecutor.prototype.execute;   // 先存原始引用
const baseExecSpy = vi.spyOn(BaseExecutor.prototype, "execute");


function proxyOptions(port = "7890") {
  return {
    proxyPoolId: "pool-a",
    connectionProxyEnabled: true,
    connectionProxyUrl: `http://127.0.0.1:${port}`,
    connectionNoProxy: "",
    vercelRelayUrl: "",
    strictProxy: false,
  };
}

function okResponse() {
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}

function rateLimited() {
  return new Response(JSON.stringify({
    error: { type: "RateLimitError", message: "too many requests" },
  }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "30" },
  });
}

// 事件只走 info/warn，payload 是 JSON。两个通道都接到同一个采集器上。
function makeLog() {
  const events = [];
  const push = (msg, payload) => {
    if (!String(msg).startsWith("EGRESS_")) return;
    try { events.push(JSON.parse(payload)); } catch { /* ignore */ }
  };
  return {
    events,
    of: (name) => events.filter((e) => e.event === name),
    log: { debug: () => {}, info: push, warn: push },
  };
}

function run(executor, sink, { port = "7890", reqId = "req-contract" } = {}) {
  return executor.execute({
    model: "some-model",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: {},
    proxyOptions: proxyOptions(port),
    reqId,
    log: sink.log,
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  rotateMock.mockReset();
  transportMock.factory = null;   // 默认走 proxyAwareFetch 路径
  baseNoResponse.enabled = false;
  baseExecSpy.mockImplementation(function (...args) {
    if (baseNoResponse.enabled) return Promise.resolve({ response: undefined, url: "", headers: new Headers() });
    return _origBaseExec.apply(this, args);
  });
});

describe("egress attempt 契约（P0-2）", () => {
  it("请求级上下文可跨 {...args} 展开共享同一序号空间", () => {
    const args = { reqId: "r1" };
    const first = egressSendCtxOf(args);
    first.seq = 7;
    // 展开后拿到的必须是同一个对象：stall 重放靠这一条接续序号
    expect(egressSendCtxOf({ ...args })).toBe(first);
    expect(egressSendCtxOf({ ...args }).seq).toBe(7);
  });

  it("发送异常只产出受控枚举，绝不带原始 message", () => {
    expect(egressSendErrorReason({ name: "AbortError" })).toBe("aborted");
    expect(egressSendErrorReason({ name: "TypeError" })).toBe("network");
    expect(egressSendErrorReason({ name: "WeirdError", message: "http://1.2.3.4:7890 secret" })).toBe("other");
    expect(egressSendErrorReason({ name: "TypeError", message: "token=abc" })).not.toContain("token");
  });

  it("emitEgressEvent 只写受控字段，不落 message", () => {
    const rows = [];
    emitEgressEvent({ info: (m, p) => rows.push([m, p]) }, "req-1", "EGRESS_SEND_ERROR", {
      phase: "rotate", n_next: 2, reason: "network",
    });
    const payload = JSON.parse(rows[0][1]);
    expect(payload).toMatchObject({ event: "EGRESS_SEND_ERROR", version: 1, req: "req-1", reason: "network" });
    expect(payload).not.toHaveProperty("msg");
  });

  it("每次拿到响应的发送 = 一条 attempt，成功/失败由最终响应裁决 terminal", async () => {
    fetchMock.mockImplementation(async () => okResponse());
    const sink = makeLog();
    const result = await run(new OpenCodeExecutor(), sink);

    const attempts = sink.of("EGRESS_ATTEMPT");
    expect(attempts.length).toBeGreaterThanOrEqual(1);
    expect(attempts[0]).toMatchObject({ n: 0, phase: "first" });
    const ns = attempts.map((a) => a.n);
    expect(ns).toEqual(ns.map((_, i) => i));   // 连续无空洞

    const terms = sink.of("EGRESS_TERMINAL");
    const finalOk = Boolean(result && result.response && result.response.ok);
    if (finalOk) {
      // 最终 2xx：绝无 terminal
      expect(terms).toHaveLength(0);
    } else {
      // 最终非 2xx（测试桩会合成 503）：失败必发恰好一条
      expect(terms).toHaveLength(1);
      expect(sink.events[sink.events.length - 1].event).toBe("EGRESS_TERMINAL");
      expect(terms[0].after_n === null || ns.includes(terms[0].after_n)).toBe(true);
    }
  });

  it("no_response 事件走受控 reason，不带原始 message", () => {
    const rows = [];
    const fakeLog = { info: (m, p) => rows.push([m, p]), warn: () => {} };
    emitEgressEvent(fakeLog, "req-nr", "EGRESS_SEND_ERROR", {
      phase: "first", n_next: 0, reason: "no_response",
    });
    const payload = JSON.parse(rows[0][1]);
    expect(payload).toMatchObject({
      event: "EGRESS_SEND_ERROR", phase: "first", n_next: 0, reason: "no_response",
    });
    expect(payload).not.toHaveProperty("msg");
    // no_response 是独立固定值，不属于 egressSendErrorReason 的五值枚举
    expect(["aborted", "timeout", "network", "bad_body", "other"]).not.toContain(payload.reason);
  });

  it("terminal 只在失败时发，且必为整条事件流最后一条", async () => {
    fetchMock.mockImplementation(async () => rateLimited());
    rotateMock.mockResolvedValue({ switched: false, reason: "no_warm_standby", switchedAt: 0 });
    const sink = makeLog();
    const result = await run(new OpenCodeExecutor(), sink);
    const terminals = sink.of("EGRESS_TERMINAL");
    const finalOk = Boolean(result && result.response && result.response.ok);
    // 正向断言：最终失败 → 恰好一条 terminal（不再允许 0 条）
    if (!finalOk) {
      expect(terminals).toHaveLength(1);
      // 最后一条事件必须是 terminal
      expect(sink.events[sink.events.length - 1].event).toBe("EGRESS_TERMINAL");
      // after_n 必须指向真实 attempt 的 n（或 null 表示没有 attempt）
      const ns = sink.of("EGRESS_ATTEMPT").map((a) => a.n);
      const lastAttemptN = ns.length ? ns[ns.length - 1] : null;
      expect(terminals[0].after_n).toBe(lastAttemptN);
    } else {
      expect(terminals).toHaveLength(0);
    }
  });

  it("失败终态（503/403/500 同源）：恰好一条 terminal 且为事件流最后一条", async () => {
    // 执行器 harness 会把 mock 的 200/403/500 归一为 503 失败终态；
    // 无论是哪种上游失败，失败必发的正向断言都必须成立。
    for (const upstream of [403, 500, 503]) {
      // 通过 transport 直接返回该状态码：执行器不会合成 503，
      // 因而真正走到 403 no_rotate / 500 / 503 各自的分支。
      transportMock.factory = () => new Response(
        JSON.stringify({ error: { type: "FreeUsageLimitError", message: "limit" } }),
        { status: upstream, headers: { "content-type": "application/json", "retry-after": "30" } },
      );
      rotateMock.mockResolvedValue({ switched: false, reason: "no_warm_standby", switchedAt: 0 });
      const sink = makeLog();
      const result = await run(new OpenCodeExecutor(), sink);
      const finalOk = Boolean(result && result.response && result.response.ok);
      expect(finalOk).toBe(false);

      // 证明执行器确实观察到了注入的上游状态（而非被替换/合成 503）
      const observed = sink.of("EGRESS_ATTEMPT");
      expect(observed.length).toBeGreaterThan(0);
      expect(observed[0].up).toBe(upstream);

      // 403 专属：验证走了 no_rotate 分类、没有触发换线
      if (upstream === 403) {
        expect(observed[0].outcome).toBe("success");
        expect(observed[0].detail).toBe("no_rotate");
        // no_rotate 不应产生任何 rotate 阶段的 attempt
        expect(observed.some((a) => a.phase === "rotate")).toBe(false);
      }

      const terms = sink.of("EGRESS_TERMINAL");
      // 正向断言：失败必发，恰好一条
      expect(terms).toHaveLength(1);
      // 最后一条事件必须是 terminal
      expect(sink.events[sink.events.length - 1].event).toBe("EGRESS_TERMINAL");
      // after_n 指向真实 attempt 的 n 或 null
      const ns = sink.of("EGRESS_ATTEMPT").map((a) => a.n);
      const lastAttemptN = ns.length ? ns[ns.length - 1] : null;
      expect(terms[0].after_n).toBe(lastAttemptN);
    }
  }, 30000);



  it("first no_response 执行器事件链：SEND_ERROR(no_response) + 恰好一条 terminal", async () => {
    // 让 super.execute 返回无 response，精确触发 executeInner 的 first no_response 分支
    baseNoResponse.enabled = true;
    const sink = makeLog();
    await run(new OpenCodeExecutor(), sink);

    const errs = sink.of("EGRESS_SEND_ERROR");
    expect(errs).toContainEqual(expect.objectContaining({
      phase: "first",
      reason: "no_response",
    }));
    // 同一事件流中，最终失败必发恰好一条 terminal，且为最后一条
    const terms = sink.of("EGRESS_TERMINAL");
    expect(terms).toHaveLength(1);
    expect(sink.events[sink.events.length - 1].event).toBe("EGRESS_TERMINAL");
  });
});

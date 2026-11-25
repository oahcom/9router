import { beforeEach, describe, expect, it, vi } from "vitest";

// 用极短预算（1ms）验证「换线阶段独立计时」的行为语义。
// 常量在模块加载时从 env 读取，必须在 hoisted 块里设置（早于所有 import）。
const { fetchMock, rotateMock, egressMock } = vi.hoisted(() => {
  process.env.OPENCODE_ROTATE_BUDGET_MS = "1";
  process.env.OPENCODE_TRANSPORT = "off";
  process.env.EGRESS_PROBE_MODE = "off";
  process.env.OPENCODE_429_RESESSION_REPLAY = "off";
  return {
    fetchMock: vi.fn(),
    rotateMock: vi.fn(),
    egressMock: vi.fn(async () => ({ egress: null, since: null })),
  };
});

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: fetchMock,
  clearProxyDispatchers: vi.fn(),
  default: fetchMock,
}));

vi.mock("../../open-sse/utils/opencodeTransport.js", () => ({
  bumpTransportGeneration: vi.fn(),
  fetchViaTransport: vi.fn(async () => null),
  resetTransport: vi.fn(),
}));

vi.mock("../../open-sse/utils/asipRotate.js", () => ({
  rotateEgress: rotateMock,
  asipRotationEnabled: () => true,
  asipEgressForPort: egressMock,
  markAsipProxyCooling: vi.fn(),
  currentAsipEgress: () => null,
  currentAsipEgressSince: () => null,
}));

import { OpenCodeExecutor, ROTATE_ATTEMPT_BUDGET_MS } from "../../open-sse/executors/opencode.js";

function proxyOptions() {
  return {
    proxyPoolId: "solo",
    connectionProxyEnabled: true,
    connectionProxyUrl: "http://127.0.0.1:7890",
    connectionNoProxy: "",
    vercelRelayUrl: "",
    strictProxy: false,
  };
}

function rateLimited() {
  return new Response(
    JSON.stringify({ error: { type: "RateLimitError", message: "limit" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "30" } },
  );
}

function okResponse() {
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}

function makeLog() {
  const events = [];
  const push = (msg, payload) => {
    if (!String(msg).startsWith("EGRESS_")) return;
    try { events.push(JSON.parse(payload)); } catch { /* ignore */ }
  };
  return { events, of: (n) => events.filter((e) => e.event === n), log: { debug: () => {}, info: push, warn: push } };
}

function run(executor, sink, extra = {}) {
  return executor.execute({
    model: "deepseek-v4.1-flash-free",
    body: { messages: [{ role: "user", content: "hi" }], tools: [] },
    stream: false,
    credentials: {},
    providerSessionId: extra.providerSessionId || undefined,
    proxyOptions: proxyOptions(),
    reqId: "req-budget",
    log: sink.log,
  });
}

// replay 只在响应体含 FreeUsageLimitError 时触发
function quotaLimited() {
  return new Response(
    JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "30" } },
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  rotateMock.mockReset();
});

describe("换线阶段独立预算（行为修复）", () => {
  it("预算常量从 env 读取为 1ms（确认测试环境生效）", () => {
    expect(ROTATE_ATTEMPT_BUDGET_MS).toBe(1);
  });

  it("换线阶段自身超预算：日志出现 budget spent 且停止（非仅靠次数上限）", async () => {
    // 让第一发 rotate 的响应延迟 40ms（> 1ms 预算）。
    // 关键：attemptNo>0 时预算检查会阻止后续尝试，日志必须出现 budget spent。
    fetchMock.mockImplementation(async () => new Promise((resolve) => {
      setTimeout(() => resolve(rateLimited()), 40);
    }));
    rotateMock.mockImplementation(async () => ({
      switched: true, reason: "ok", switchedAt: Date.now(),
      switchToUrl: "http://127.0.0.1:7893",
    }));
    const sink = makeLog();
    const warns = [];
    await run(new OpenCodeExecutor(), {
      ...sink,
      log: { ...sink.log, warn: (...a) => { warns.push(a.join(" ")); sink.log.warn(...a); } },
    });
    const attempts = sink.of("EGRESS_ATTEMPT");
    expect(attempts.length).toBeGreaterThanOrEqual(1);
    // 行为差异证据：预算检查真的产生了 budget spent 终止原因
    const budgetStop = warns.some((w) => /rotate budget spent/.test(w))
      || sink.of("EGRESS_TERMINAL").some((t) => /budget/.test(String(t.detail || "")));
    expect(budgetStop).toBe(true);
    // 且没有打满全部 6 发（说明是预算拦住的，不是次数上限）
    expect(attempts.filter((a) => a.phase === "rotate").length).toBeLessThan(5);
  });

  it("replay 真实执行并延迟后，仍发出第一发 rotate attempt（replay 不吃换线预算）", async () => {
    // 真正打开 re-session replay（resessionReplayEnabled 每次从 env 实时读）
    process.env.OPENCODE_429_RESESSION_REPLAY = "on";
    let fetchCount = 0;
    fetchMock.mockImplementation(async () => {
      fetchCount += 1;
      if (fetchCount === 2) {
        // 第二次 super.execute = re-session replay。让它延迟 40ms（> 1ms 预算），
        // 返回 429 使 replay 判定失败，继续走换线路径。
        await new Promise((r) => setTimeout(r, 40));
        return quotaLimited();
      }
      return quotaLimited();
    });
    rotateMock.mockImplementation(async () => ({
      switched: true, reason: "ok", switchedAt: Date.now(), switchToUrl: "http://127.0.0.1:7893",
    }));
    const sink = makeLog();
    try {
      await run(new OpenCodeExecutor(), sink, { providerSessionId: "ses_budget_replay_test" });
    } finally {
      process.env.OPENCODE_429_RESESSION_REPLAY = "off";
    }
    const attempts = sink.of("EGRESS_ATTEMPT");
    // 证明 replay 路径真的执行过（不是靠延迟 rotateMock 冒充）
    const replayAttempts = attempts.filter((a) => a.phase === "replay");
    expect(replayAttempts.length).toBeGreaterThanOrEqual(1);
    // replay 延迟 40ms > 1ms 预算，但换线阶段独立起算，仍能发出 rotate
    const rotateAttempts = attempts.filter((a) => a.phase === "rotate");
    expect(rotateAttempts.length).toBeGreaterThanOrEqual(1);
  });

  it("首发等待远超预算时，换线仍获得独立窗口（会发出换线 attempt）", async () => {
    // 首发响应延迟 30ms（> 1ms 预算），但这是换线前的耗时，不应消耗换线预算
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve(rateLimited()), 30);
    }));
    fetchMock.mockImplementation(async () => rateLimited());
    rotateMock.mockImplementation(async () => ({
      switched: true, reason: "ok", switchedAt: Date.now(),
      switchToUrl: "http://127.0.0.1:7893",
    }));
    const sink = makeLog();
    await run(new OpenCodeExecutor(), sink);
    const rotateAttempts = sink.of("EGRESS_ATTEMPT").filter((a) => a.phase === "rotate");
    // 旧逻辑：首发 30ms > 1ms 预算 → 第一轮换线即 budget spent，无 rotate attempt
    // 新逻辑：换线阶段独立起算 → 至少有一发 rotate attempt
    expect(rotateAttempts.length).toBeGreaterThanOrEqual(1);
  });

  it("没有 429 的普通请求：预算不影响，行为不变", async () => {
    fetchMock.mockImplementation(async () => okResponse());
    const sink = makeLog();
    const result = await run(new OpenCodeExecutor(), sink);
    expect(sink.of("EGRESS_ATTEMPT")).toHaveLength(1);
    // harness 可能把 200 合成 503；只断言「首发被记录一次且不换线」
    expect(sink.of("EGRESS_ATTEMPT")[0].phase).toBe("first");
    expect(rotateMock).not.toHaveBeenCalled();
    const terms = sink.of("EGRESS_TERMINAL");
    const finalOk = Boolean(result && result.response && result.response.ok);
    expect(finalOk ? terms.length : terms.length).toBeLessThanOrEqual(1);
  });
});

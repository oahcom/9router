import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock, rotateMock, egressMock, markAsipProxyCoolingMock } = vi.hoisted(() => {
  process.env.EGRESS_PROBE_MODE = "off";
  process.env.OPENCODE_TRANSPORT = "off";
  return {
    fetchMock: vi.fn(),
    rotateMock: vi.fn(),
    egressMock: vi.fn(async () => ({ egress: null, tag: null, since: null })),
    markAsipProxyCoolingMock: vi.fn(() => 0),
  };
});

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: fetchMock,
  clearProxyDispatchers: vi.fn(),
  default: fetchMock,
}));

vi.mock("../../open-sse/utils/asipRotate.js", () => ({
  rotateEgress: rotateMock,
  asipRotationEnabled: () => true,
  // 执行器按端口取出口身份；默认「未知」，个别用例可改成 tag / IP。
  asipEgressForPort: egressMock,
  // 执行器每个请求读一次当前出口地址，429 时交给 asip 查换线表。
  currentAsipEgress: () => null,
  currentAsipEgressSince: () => null,
  // 换到另一台闸时要给原端口打短冷却；以前用例的 asip 回包从不带 switchToUrl，
  // 这个依赖没被触发过，缺了会在「第二跳落在已用地址」那条用例里炸。
  markAsipProxyCooling: markAsipProxyCoolingMock,
  isAsipProxyCooling: () => false,
}));

import { getExecutor } from "../../open-sse/executors/index.js";
import { OPENCODE_SESSION_RE } from "../../open-sse/executors/opencode.js";
import {
  resetEgressState,
  identifyFixedEgress,
  getEgressCooldown,
  markEgressCooling,
} from "../../open-sse/utils/egress.js";

const MODEL = "nemotron-3-ultra-free";
const TARGET = "https://opencode.ai/inference/v1/chat/completions";

function pool(id, url, extra = {}) {
  return {
    proxyPoolId: id,
    connectionProxyEnabled: true,
    connectionProxyUrl: url,
    connectionNoProxy: "",
    vercelRelayUrl: "",
    strictProxy: false,
    ...extra,
  };
}

function okResponse() {
  return new Response("{}", {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function rateLimitedResponse({ headers = {}, body = {}, type = "FreeUsageLimitError" } = {}) {
  return new Response(JSON.stringify({
    type: "error",
    error: {
      type,
      message: "Rate limit exceeded",
      ...body,
    },
  }), {
    status: 429,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeBody(text = "hello") {
  return {
    messages: [{ role: "user", content: text }],
    tools: [{ type: "function", function: { name: "read", description: "client read" } }],
  };
}

// 系统提示里的工作目录是每次 execute 现生成的随机临时路径，不属于「body 被改写」
// 的范畴。比对前抹成占位符，其余结构仍逐字段严格比对。
function normalizedBody(raw) {
  const scrub = (value) => {
    if (typeof value === "string") {
      return value.replace(
        /(Working directory: |Workspace root folder: )\S+/g,
        "$1<runtime-tmp>",
      );
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, inner] of Object.entries(value)) out[key] = scrub(inner);
      return out;
    }
    return value;
  };
  return scrub(JSON.parse(raw));
}

function run(executor, { body, proxyOptions, providerSessionId, credentials = { rawHeaders: {} } }) {
  return executor.execute({
    model: MODEL,
    body,
    stream: false,
    credentials,
    providerSessionId,
    clientTool: "claude",
    proxyOptions,
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  rotateMock.mockReset();
  egressMock.mockReset();
  egressMock.mockResolvedValue({ egress: null, tag: null, since: null });
  markAsipProxyCoolingMock.mockReset();
  resetEgressState();
});

// 备选出口机制已整个删除（单池布局下恒为空集）。429 之后唯一还能换来新出口的
// 动作是 asip 换线，所以这一组用例断言的都是「asip 换了 / 没换」两条路。
function asipRotated(extra = {}) {
  rotateMock.mockImplementation(async () => ({ switched: true, switchedAt: Date.now(), reason: "ok", ...extra }));
}

describe("OpenCode free-lane egress switching", () => {
  it("on 429: asks asip, then retries exactly once with the original body", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    const body = makeBody("retry-body");
    asipRotated();

    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse({ type: "RateLimitError", headers: { "retry-after": "120" } }))
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body, proxyOptions, providerSessionId: "conv-switch-1" });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rotateMock).toHaveBeenCalledTimes(1);

    const first = fetchMock.mock.calls[0];
    const second = fetchMock.mock.calls[1];
    // 出口没有第二个可选，两次都必须落在同一条 proxy 上 —— 变的只有隧道。
    expect(first[2].connectionProxyUrl).toBe("http://proxy-a.example:8080");
    expect(second[2].connectionProxyUrl).toBe("http://proxy-a.example:8080");

    const firstSession = first[1].headers["x-opencode-session"];
    const secondSession = second[1].headers["x-opencode-session"];
    expect(firstSession).toMatch(OPENCODE_SESSION_RE);
    expect(secondSession).toMatch(OPENCODE_SESSION_RE);
    // 出口身份没变，但 429 重试仍强制在池内换下一个会话：上游按 session 也有
    // 一层门控，沿用刚被 429 的那个 session 只会再撞一次。
    expect(secondSession).not.toBe(firstSession);

    expect(normalizedBody(second[1].body)).toEqual(normalizedBody(first[1].body));

    // Fixed proxy egresses are not cooled here: sing-box owns the exit IP and
    // rotates it underneath the same proxy URL.
    expect(getEgressCooldown(identifyFixedEgress(TARGET, primary))).toBeNull();
  });

  it("treats 403 FreeTierError as rate429 and rotates the rate-limited egress IP", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    const body = makeBody("free-tier-egress-reputation");
    asipRotated();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        type: "error",
        error: { type: "FreeTierError", message: "Free tier blocked for this egress IP" },
      }), { status: 403, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body, proxyOptions, providerSessionId: "conv-free-tier-abuse" });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rotateMock).toHaveBeenCalledTimes(1);
    expect(rotateMock.mock.calls[0][0]).toBe("rate429");
    expect(normalizedBody(fetchMock.mock.calls[1][1].body))
      .toEqual(normalizedBody(fetchMock.mock.calls[0][1].body));
  });

  it("continues rotating when a later hop returns Free usage limit 429", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    asipRotated();
    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse({ type: "RateLimitError" }))
      .mockResolvedValueOnce(rateLimitedResponse({
        body: { message: "Free usage limit reached. Subscribe to OpenCode Go to keep going." },
      }))
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, {
      body: makeBody("quota-after-egress-hop"), proxyOptions,
      providerSessionId: "conv-quota-after-hop",
    });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Both 429 responses are tied to the current egress and must be reported.
    expect(rotateMock).toHaveBeenCalledTimes(2);
    expect(rotateMock.mock.calls.map(call => call[0])).toEqual(["rate429", "rate429"]);
    expect(result.response.status).toBe(200);
  });

  it("rotates and retries OpenCode Free usage exhaustion as an IP-level 429", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    asipRotated();
    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse({
        body: { message: "Free usage limit reached. Subscribe to OpenCode Go to keep going." },
      }))
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, {
      body: makeBody("ip-quota"), proxyOptions,
      providerSessionId: "conv-ip-quota",
    });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rotateMock).toHaveBeenCalledTimes(1);
    expect(rotateMock.mock.calls[0][0]).toBe("rate429");
    expect(getEgressCooldown(identifyFixedEgress(TARGET, primary))).toBeNull();
  });

  it("ignores the retired same-egress re-session flag for IP-level FreeUsageLimitError", async () => {
    const previous = process.env.OPENCODE_429_RESESSION_REPLAY;
    process.env.OPENCODE_429_RESESSION_REPLAY = "on";
    try {
      const executor = getExecutor("opencode");
      const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
      fetchMock.mockResolvedValueOnce(rateLimitedResponse());
      rotateMock.mockResolvedValueOnce({
        switched: false, switchedAt: 0, reason: "too_frequent", lineChanged: false,
      });

      const result = await run(executor, {
        body: makeBody("no-session-replay"),
        proxyOptions,
        providerSessionId: "conv-no-session-replay",
      });

      expect(result.response.status).toBe(429);
      expect(rotateMock).toHaveBeenCalledTimes(1);
      expect(rotateMock.mock.calls[0][0]).toBe("rate429");
      // No same-egress second send: the failed IP is handed to ASIP only.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_429_RESESSION_REPLAY;
      else process.env.OPENCODE_429_RESESSION_REPLAY = previous;
    }
  });

  it("on a FreeUsageLimitError: still asks asip, and the session follows the egress", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    const body = makeBody("ip-scoped");
    asipRotated();

    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse())
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body, proxyOptions, providerSessionId: "conv-free-ip" });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0];
    const second = fetchMock.mock.calls[1];
    // The IP is quota-limited; asip swaps it underneath the same proxy URL.
    expect(first[2].connectionProxyUrl).toBe("http://proxy-a.example:8080");
    expect(second[2].connectionProxyUrl).toBe("http://proxy-a.example:8080");
    expect(normalizedBody(second[1].body)).toEqual(normalizedBody(first[1].body));
  });


  it("第七闸口没有 /128：按池节点 tag 分池，换节点后不复用旧会话", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    const body = makeBody("node-pool");
    egressMock.mockResolvedValueOnce({ egress: null, tag: "node-A", since: 1 });
    egressMock.mockResolvedValueOnce({ egress: null, tag: "node-B", since: 2 });
    fetchMock.mockResolvedValue(okResponse());

    await run(executor, { body, proxyOptions, providerSessionId: "conv-node-a" });
    await run(executor, { body, proxyOptions, providerSessionId: "conv-node-b" });

    const firstSession = fetchMock.mock.calls[0][1].headers["x-opencode-session"];
    const secondSession = fetchMock.mock.calls[1][1].headers["x-opencode-session"];
    expect(firstSession).toMatch(OPENCODE_SESSION_RE);
    expect(secondSession).toMatch(OPENCODE_SESSION_RE);
    expect(secondSession).not.toBe(firstSession);
  });

  it("429 换到池节点后，重试使用新节点的会话池", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    const body = makeBody("node-rotate");
    egressMock.mockResolvedValue({ egress: null, tag: "node-A", since: 1 });
    asipRotated({ switchToNode: "node-B" });
    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse())
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body, proxyOptions, providerSessionId: "conv-node-rotate" });
    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSession = fetchMock.mock.calls[0][1].headers["x-opencode-session"];
    const secondSession = fetchMock.mock.calls[1][1].headers["x-opencode-session"];
    expect(secondSession).not.toBe(firstSession);
  });

  it("429 换到新 IP 后，重试使用新 IP 的会话池", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    const body = makeBody("ip-rotate");
    egressMock.mockResolvedValue({ egress: "2a09:bac5:1::1", tag: "line-A", since: 1 });
    asipRotated({ switchToEgress: "2a09:bac5:2::2" });
    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse())
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body, proxyOptions, providerSessionId: "conv-ip-rotate" });
    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSession = fetchMock.mock.calls[0][1].headers["x-opencode-session"];
    const secondSession = fetchMock.mock.calls[1][1].headers["x-opencode-session"];
    expect(secondSession).not.toBe(firstSession);
  });

  it("on direct-egress FreeUsageLimitError: retries only after ASIP reports an egress rotation", async () => {
    const executor = getExecutor("opencode");
    // Direct primary: no connectionProxyUrl.
    const proxyOptions = {
      proxyPoolId: null,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    };
    const body = makeBody("direct-quota");
    asipRotated();

    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse())
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body, proxyOptions, providerSessionId: "conv-direct-quota" });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0];
    const second = fetchMock.mock.calls[1];
    expect(first[2].connectionProxyUrl || "").toBe("");
    expect(second[2].connectionProxyUrl || "").toBe("");
    expect(normalizedBody(second[1].body)).toEqual(normalizedBody(first[1].body));
    // The second send is the ASIP-confirmed egress retry, not a same-egress
    // session replay. The request body remains byte-equivalent.
    expect(second[1].headers["x-opencode-session"]).toMatch(OPENCODE_SESSION_RE);
  });
  it("tags every EGRESS warn with the request id it was given", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    const warn = vi.fn();
    const log = { warn, debug: vi.fn(), info: vi.fn() };
    asipRotated();

    fetchMock.mockResolvedValueOnce(rateLimitedResponse()).mockResolvedValueOnce(okResponse());

    const result = await executor.execute({
      model: MODEL,
      body: makeBody("tagged"),
      stream: false,
      credentials: { rawHeaders: {} },
      clientTool: "claude",
      proxyOptions,
      providerSessionId: "conv-tagged",
      log,
      reqId: "abc1234",
    });

    expect(result.response.status).toBe(200);
    const messages = warn.mock.calls.map((call) => String(call[1]));
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every((message) => message.includes("(req=abc1234)"))).toBe(true);
  });

  it("survives a namespace logger whose warn is getter-only", async () => {
    // 2026-10-30 01:28 线上 502 的复现：log 是 webpack 模块导出对象，warn 只有 getter。
    // 旧实现 Object.create(log) 之后直接赋值 -> TypeError: Cannot set property warn of
    // #<Object> which has only a getter，每个请求直接 502。普通对象 {warn} 测不出来。
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    const warn = vi.fn();
    const namespaceLog = Object.create(null);
    Object.defineProperty(namespaceLog, "warn", { get: () => warn, enumerable: true });
    Object.defineProperty(namespaceLog, "debug", { value: vi.fn(), enumerable: true });
    Object.defineProperty(namespaceLog, "info", { value: vi.fn(), enumerable: true });
    asipRotated();

    fetchMock.mockResolvedValueOnce(rateLimitedResponse()).mockResolvedValueOnce(okResponse());

    const result = await executor.execute({
      model: MODEL,
      body: makeBody("getter-only"),
      stream: false,
      credentials: { rawHeaders: {} },
      clientTool: "claude",
      proxyOptions,
      providerSessionId: "conv-getter-only",
      log: namespaceLog,
      reqId: "abc9999",
    });

    expect(result.response.status).toBe(200);
    expect(warn.mock.calls.some((call) => String(call[1]).includes("(req=abc9999)"))).toBe(true);
  });

  it("leaves warn lines untagged when no request id is supplied", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    const warn = vi.fn();
    const log = { warn, debug: vi.fn(), info: vi.fn() };
    asipRotated();

    fetchMock.mockResolvedValueOnce(rateLimitedResponse()).mockResolvedValueOnce(okResponse());

    const result = await executor.execute({
      model: MODEL,
      body: makeBody("untagged"),
      stream: false,
      credentials: { rawHeaders: {} },
      clientTool: "claude",
      proxyOptions,
      providerSessionId: "conv-untagged",
      log,
    });

    expect(result.response.status).toBe(200);
    const messages = warn.mock.calls.map((call) => String(call[1]));
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every((message) => !message.includes("req="))).toBe(true);
  });
  it("stops after the configured attempt budget when asip rotation never fixes the 429", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    asipRotated();

    // 首发 + OPENCODE_ROTATE_ATTEMPTS(默认 6) 发，每发都换线、每发都 429。
    fetchMock.mockResolvedValue(rateLimitedResponse({ type: "RateLimitError", headers: { "retry-after": "30" } }));

    const result = await run(executor, { body: makeBody(), proxyOptions, providerSessionId: "conv-once" });

    expect(result.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(6); // 1 首发 + 5 换线重试（MAX_ROTATE_ATTEMPTS=6）
    expect(getEgressCooldown(identifyFixedEgress(TARGET, primary))).toBeNull();
  });

  it("rotates an IP-level Free usage 429 after a proactive cooldown handoff", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    markEgressCooling(identifyFixedEgress(TARGET, primary), 120_000);
    asipRotated({ switchToUrl: "http://proxy-b.example:8080" });
    fetchMock
      .mockResolvedValueOnce(rateLimitedResponse({
        body: { message: "Free usage limit reached. Subscribe to OpenCode Go to keep going." },
      }))
      .mockResolvedValueOnce(okResponse());

    const result = await run(executor, {
      body: makeBody("provider-quota-after-cooldown-rotation"),
      proxyOptions,
      providerSessionId: "conv-provider-quota-cooldown",
    });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rotateMock).toHaveBeenCalled();
    expect(rotateMock.mock.calls.at(-1)[0]).toBe("rate429");
  });

  it("keeps a fixed proxy when asked to cool it (the rotation manager owns the exit IP)", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };

    markEgressCooling(identifyFixedEgress(TARGET, primary), 120_000);
    fetchMock.mockResolvedValueOnce(okResponse());

    const result = await run(executor, { body: makeBody(), proxyOptions, providerSessionId: "conv-proactive" });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][2].connectionProxyUrl).toBe("http://proxy-a.example:8080");
  });

  it("returns the 429 without cooling a fixed proxy when Retry-After is only in the body", async () => {
    const executor = getExecutor("opencode");
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };
    asipRotated();

    fetchMock.mockResolvedValue(rateLimitedResponse({ type: "RateLimitError", body: { retry_after: 90 } }));

    const result = await run(executor, { body: makeBody(), proxyOptions, providerSessionId: "conv-body-retry" });

    expect(result.response.status).toBe(429);
    expect(getEgressCooldown(identifyFixedEgress(TARGET, primary))).toBeNull();
  });

  it("ignores a downstream native x-opencode-session and sends a daily one", async () => {
    const executor = getExecutor("opencode");
    const native = `ses_0123456789ab${"A".repeat(14)}`;
    const primary = pool("a", "http://proxy-a.example:8080");
    const proxyOptions = { ...primary };

    fetchMock.mockResolvedValueOnce(okResponse());

    await run(executor, {
      body: makeBody(),
      proxyOptions,
      providerSessionId: "conv-native",
      credentials: { rawHeaders: { "x-opencode-session": native } },
    });

    const sent = fetchMock.mock.calls[0][1].headers["x-opencode-session"];
    expect(sent).not.toBe(native);
    expect(sent).toMatch(OPENCODE_SESSION_RE);
  });

  it("picks a separate 15-session pool per egress", () => {
    const executor = getExecutor("opencode");
    const credentials = { rawHeaders: {} };
    const body = makeBody();
    const prepare = (egressId) => executor.prepareRequestCredentials({
      body,
      credentials,
      providerSessionId: "conv-session-egress",
      clientTool: "claude",
      egressId,
    })._opencodeSession;

    const byEgress = new Map();
    for (let i = 0; i < 900; i++) {
      const egressId = `proxy:${i % 3}`;
      if (!byEgress.has(egressId)) byEgress.set(egressId, new Set());
      byEgress.get(egressId).add(prepare(egressId));
    }
    for (const seen of byEgress.values()) {
      expect(seen.size).toBe(15);
      for (const id of seen) expect(id).toMatch(OPENCODE_SESSION_RE);
    }
    const signatures = new Set([...byEgress.values()].map((s) => [...s].sort().join("|")));
    expect(signatures.size).toBe(3);
  });

  it("does not probe direct egress on the normal path", async () => {
    const executor = getExecutor("opencode");
    fetchMock.mockResolvedValueOnce(okResponse());

    await run(executor, { body: makeBody(), proxyOptions: null, providerSessionId: "conv-no-probe" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("OpenCode 429 in-place guard", () => {
  it("stops at one send when asip reports neither a new port nor a switched line", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    // coalesced / too_frequent：这次调用没换线，switchedAt 也是旧的 —— 再打一发
    // 就是同一个端口上的同一条隧道，必然还是同一个 429。
    rotateMock.mockImplementation(async () => ({
      switched: false, switchedAt: 0, reason: "coalesced", switchToUrl: null,
    }));
    fetchMock.mockResolvedValue(rateLimitedResponse());

    const result = await run(executor, {
      body: makeBody("coalesced"), proxyOptions, providerSessionId: "conv-coalesced",
    });

    expect(result.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a second hop that lands on the address already used by the first", async () => {
    const executor = getExecutor("opencode");
    const proxyOptions = { ...pool("a", "http://proxy-a.example:8080") };
    // 六条线共用一个 /64 池：第二跳换到了另一台闸，但出口还是第一跳那个 /128。
    rotateMock
      .mockResolvedValueOnce({
        switched: true, switchedAt: Date.now(), reason: "ok",
        switchToUrl: "http://proxy-b.example:8080", switchToEgress: "2a09:bac5:7777::1",
      })
      .mockResolvedValue({
        switched: true, switchedAt: Date.now(), reason: "ok",
        switchToUrl: "http://proxy-c.example:8080", switchToEgress: "2a09:bac5:7777::1",
      });
    fetchMock.mockResolvedValue(rateLimitedResponse({ type: "RateLimitError" }));

    const result = await run(executor, {
      body: makeBody("reuse-ip"), proxyOptions, providerSessionId: "conv-reuse-ip",
    });

    expect(result.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 换闸改的是 proxyOptions.url（resolveConnectionProxyUrl 优先读它），
    // connectionProxyUrl 仍是 provider 配的那条。
    expect(fetchMock.mock.calls[1][2].url || fetchMock.mock.calls[1][2].connectionProxyUrl)
      .toBe("http://proxy-b.example:8080");
  });
});

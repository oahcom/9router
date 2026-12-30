// #4983: OpenCode's free-tier gate rejects requests whose *egress IP* it has
// flagged with 403 FreeTierError.
//
// proxyAwareFetch now preserves proxied 403 FreeTierError rejections (without
// bypassing ASIP via an unaccounted direct replay) so the OpenCode executor
// can classify it as rate429 and notify ASIP to rotate the IP. strictProxy and
// non-gate 403s likewise pass through untouched.
import { beforeEach, describe, expect, it, vi } from "vitest";

const FREE_TIER_403 = JSON.stringify({
  type: "error",
  error: { type: "FreeTierError", message: "OpenCode's free tier can only be used from within OpenCode." },
});
const OTHER_403 = JSON.stringify({ error: { type: "permission_error", message: "quota exhausted" } });

// Captured as originalFetch when proxyFetch.js loads; proxy attempts carry an
// undici dispatcher, direct attempts do not.
const fetchMock = vi.fn();
globalThis.fetch = fetchMock;

// getDispatcher() imports undici lazily on the proxy path.
vi.mock("undici", () => ({
  Agent: class {},
  ProxyAgent: class {},
  // proxyDispatcher.js 现在同时 import 这个（socks5 出口用）：桩里少一个，
  // 整条 strictProxy 路径就报 "No Socks5ProxyAgent export is defined"。
  Socks5ProxyAgent: class {},
}));

const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

function proxiedThenDirect({ proxiedResponse, directResponse }) {
  fetchMock.mockImplementation(async (_url, opts = {}) =>
    opts.dispatcher ? proxiedResponse() : directResponse());
}

const PROXY = { enabled: true, url: "http://127.0.0.1:9999" };

beforeEach(() => {
  fetchMock.mockReset();
});

describe("proxied 403 FreeTierError preserves rejection without direct replay (#4983)", () => {
  it("replays once on the direct egress and returns its 200", async () => {
    // Contract updated in proxyFetch.js (preserveFreeTierRejection): preserve
    // 403 FreeTierError on the proxied path without an unaccounted direct replay.
    proxiedThenDirect({
      proxiedResponse: () => new Response(FREE_TIER_403, { status: 403, headers: { "content-type": "application/json" } }),
      directResponse: () => new Response("must not run", { status: 200 }),
    });

    const res = await proxyAwareFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST", body: "{}" }, PROXY);

    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FREE_TIER_403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.dispatcher).toBeTruthy();
  });

  it("keeps strictProxy on the configured path — returns the 403, no replay", async () => {
    proxiedThenDirect({
      proxiedResponse: () => new Response(FREE_TIER_403, { status: 403, headers: { "content-type": "application/json" } }),
      directResponse: () => new Response("must not run", { status: 200 }),
    });

    const res = await proxyAwareFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST", body: "{}" }, { ...PROXY, strictProxy: true });

    expect(res.status).toBe(403);
    expect(await res.text()).toBe(FREE_TIER_403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns a non-gate 403 untouched, without a direct replay", async () => {
    proxiedThenDirect({
      proxiedResponse: () => new Response(OTHER_403, { status: 403, headers: { "content-type": "application/json", "x-request-id": "req-1" } }),
      directResponse: () => new Response("must not run", { status: 200 }),
    });

    const res = await proxyAwareFetch("https://api.example.com/v1/chat", { method: "POST", body: "{}" }, PROXY);

    expect(res.status).toBe(403);
    expect(res.headers.get("x-request-id")).toBe("req-1");
    expect(await res.text()).toBe(OTHER_403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a proxied 200 stream untouched — one call, body not consumed", async () => {
    proxiedThenDirect({
      proxiedResponse: () => new Response("data: chunk\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
      directResponse: () => new Response("must not run", { status: 200 }),
    });

    const res = await proxyAwareFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST", body: "{}" }, PROXY);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: chunk\n");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces the original 403 safely when reading the 403 body throws", async () => {
    const broken = new Response(FREE_TIER_403, { status: 403, headers: { "content-type": "application/json" } });
    broken.text = async () => { throw new Error("body read aborted"); };
    fetchMock.mockImplementationOnce(async () => broken);

    const res = await proxyAwareFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST", body: "{}" }, PROXY);

    expect(res).toBe(broken);
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

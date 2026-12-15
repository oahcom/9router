// End-to-end wire fixture test for daemon.py::_slot_redirect_payload:
// Uses the real open-sse/utils/asipRotate.js UDS client (no mock on asipRotate)
// against a local Unix socket returning the exact legacy daemon payload shape
// during boot grace: line_unknown=true, reason="no_healthy_slot",
// restart_required=false, no switch_to_*, and a recent non-zero switched_at.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { fetchMock, bumpMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  bumpMock: vi.fn(),
}));

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "asip-nhs-fixture-"));
const SOCK = path.join(DIR, "rotate.sock");
const TOKEN_FILE = path.join(DIR, "api-token");
fs.writeFileSync(TOKEN_FILE, "fixture-token", { mode: 0o600 });
process.env.EGRESS_PROBE_MODE = "off";
process.env.OPENCODE_TRANSPORT = "off";
process.env.ASIP_SOCKET = SOCK;
process.env.ASIP_TOKEN_FILE = TOKEN_FILE;
process.env.ASIP_TIMEOUT_MS = "1000";
process.env.ASIP_SELF_RESTART_DISABLED = "1";
delete process.env.ASIP_DISABLED;

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: fetchMock,
  clearProxyDispatchers: vi.fn(),
  default: fetchMock,
}));

vi.mock("../../open-sse/utils/opencodeTransport.js", () => ({
  bumpTransportGeneration: bumpMock,
  fetchViaTransport: vi.fn(async () => null),
  resetTransport: vi.fn(),
}));

const { getExecutor } = await import("../../open-sse/executors/index.js");
const { resetEgressState } = await import("../../open-sse/utils/egress.js");
const {
  clearAsipProxyCooling,
  forgetActiveLine,
  resetPortLinesForTest,
} = await import("../../open-sse/utils/asipRotate.js");

let server = null;
const sockets = new Set();

function startFixtureDaemon(rotatePayload) {
  return new Promise((resolve) => {
    try { fs.unlinkSync(SOCK); } catch {}
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!buf.includes("\r\n\r\n")) return;
        const firstLine = buf.split("\r\n")[0] || "";
        const payload = firstLine.includes("GET /slots")
          ? { ok: true, slots: [] }
          : rotatePayload;
        const body = JSON.stringify(payload);
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
          "Content-Length: " + Buffer.byteLength(body) + "\r\n" +
          "Connection: close\r\n\r\n" + body
        );
        socket.end();
      });
    });
    server.listen(SOCK, () => resolve());
  });
}

beforeEach(() => {
  fs.writeFileSync(TOKEN_FILE, "fixture-token", { mode: 0o600 });
  fetchMock.mockReset();
  bumpMock.mockReset();
  forgetActiveLine();
  resetPortLinesForTest();
  resetEgressState();
  clearAsipProxyCooling("http://127.0.0.1:7890");
});

afterEach(() => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  if (server) {
    server.close();
    server = null;
  }
  try { fs.unlinkSync(SOCK); } catch {}
});

afterAll(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("OpenCodeExecutor + real asipRotate wire fixture for _slot_redirect_payload", () => {
  it("performs zero further upstream attempts on no_healthy_slot + line_unknown + recent switched_at + restart_required=false", async () => {
    // Exact shape emitted by daemon.py::_slot_redirect_payload during boot grace:
    await startFixtureDaemon({
      ok: false,
      switched: false,
      reason: "no_healthy_slot",
      line_unknown: true,
      switched_at: Date.now() / 1000,
      restart_required: false,
      switch_to: null,
      switch_to_url: null,
      switch_to_tag: null,
      switch_to_egress: null,
      switch_to_node: null,
      active_tag: null,
      active_egress: null,
      avoid_port_until: 0,
    });

    fetchMock
      .mockResolvedValueOnce(new Response(
        JSON.stringify({
          type: "error",
          error: { type: "FreeUsageLimitError", message: "Free usage limit reached." },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ))
      .mockResolvedValueOnce(new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }));

    const executor = getExecutor("opencode");
    const result = await executor.execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "fixture-nhs" }], tools: [] },
      stream: false,
      credentials: { rawHeaders: {} },
      clientTool: "claude",
      proxyOptions: {
        proxyPoolId: "slot-0",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://127.0.0.1:7890",
        connectionNoProxy: "",
        vercelRelayUrl: "",
        strictProxy: false,
      },
      providerSessionId: "conv-fixture-nhs",
      log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      reqId: "nhsfix001",
    });

    expect(result.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bumpMock).not.toHaveBeenCalled();
  });
});

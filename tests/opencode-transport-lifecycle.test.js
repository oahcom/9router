import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { getEventListeners } from "node:events";
import { forward } from "../open-sse/utils/opencodeTransport.js";

const mkTransport = (port) => ({ port, token: "test-token", inflight: 0, retired: false });
const abortListeners = (signal) => getEventListeners(signal, "abort").length;

let server;
let port;
let mode = "normal";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (mode === "silent") return; // never answer
      if (mode === "destroy") return req.socket.destroy();
      if (mode === "respond-then-destroy") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("ok");
        res.flushHeaders?.();
        setTimeout(() => req.socket.destroy(), 10);
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

describe("opencodeTransport.forward lifecycle", () => {
  it("normal completion: body consumed, inflight 0, abort listener removed", async () => {
    mode = "normal";
    const t = mkTransport(port);
    const c = new AbortController();
    const res = await forward(t, { hello: "world" }, c.signal);
    expect(await res.text()).toBe("ok");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });

  it("abort mid-flight: rejects, inflight 0, listener removed", async () => {
    mode = "silent";
    const t = mkTransport(port);
    const c = new AbortController();
    const p = forward(t, { big: "x".repeat(1024) }, c.signal);
    setTimeout(() => c.abort(), 40);
    await expect(p).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });

  it("signal already aborted: rejects and inflight returns to 0", async () => {
    mode = "normal";
    const t = mkTransport(port);
    const c = new AbortController();
    c.abort();
    await expect(forward(t, { a: 1 }, c.signal)).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });

  it("connection refused: rejects, inflight 0", async () => {
    const dead = http.createServer();
    await new Promise((r) => dead.listen(0, "127.0.0.1", r));
    const deadPort = dead.address().port;
    await new Promise((r) => dead.close(r));
    const t = mkTransport(deadPort);
    const c = new AbortController();
    await expect(forward(t, { a: 1 }, c.signal)).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });

  it("synchronous http.request throw (illegal header): rejects, inflight 0", async () => {
    const t = mkTransport(port);
    t.token = "bad\ntoken";
    await expect(forward(t, { a: 1 }, null)).rejects.toBeTruthy();
    expect(t.inflight).toBe(0);
  });

  it("server never responds with header budget: destroys, inflight 0, listener removed", async () => {
    mode = "silent";
    const t = mkTransport(port);
    const c = new AbortController();
    await expect(forward(t, { a: 1 }, c.signal, 150)).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });

  it("server responds then drops the socket: inflight 0 exactly once", async () => {
    mode = "respond-then-destroy";
    const t = mkTransport(port);
    const c = new AbortController();
    try {
      const res = await forward(t, { a: 1 }, c.signal);
      try { await res.text(); } catch { /* truncated */ }
    } catch { /* rejected on write */ }
    await new Promise((r) => setTimeout(r, 150));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });

  it("timeout followed by error/close: done() is idempotent (never negative)", async () => {
    mode = "silent";
    const t = mkTransport(port);
    const c = new AbortController();
    const p = forward(t, { a: 1 }, c.signal, 80).catch(() => "rejected");
    await p;
    await new Promise((r) => setTimeout(r, 200));
    expect(t.inflight).toBe(0);
    expect(abortListeners(c.signal)).toBe(0);
  });
});

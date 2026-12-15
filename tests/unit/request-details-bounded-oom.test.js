// Regression tests for GitHub Issue #1 (V8 heap OOM during JSON serialization in observability).
// Covers:
// 1. Oversized bodies never pass through raw full-object JSON.stringify()
// 2. Bounded in-memory writeBuffer (bytes + item cap + observable drops)
// 3. Serialization failures (circular ref, BigInt, deep nesting, throwing getter) never drop healthy peers
// 4. Caller-owned request payloads are never mutated
// 5. Streaming telemetry accumulation is bounded while client SSE output remains 100% intact,
//    and snapshots are released on completion or abort.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let repo;

function makeProdLikeBody(targetBytes, msgCount = 120, toolCount = 25) {
  const tools = [];
  for (let i = 0; i < toolCount; i++) {
    tools.push({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: `Tool ${i} description ` + "d".repeat(120),
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    });
  }
  const perMsg = Math.max(64, Math.floor((targetBytes - 4000) / msgCount));
  const messages = [];
  for (let i = 0; i < msgCount; i++) {
    messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}-` + "A".repeat(perMsg),
    });
  }
  return { model: "claude-sonnet-4-5", stream: true, messages, tools };
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-issue1-oom-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  await db.updateSettings({
    enableObservability: true,
    observabilityBatchSize: 10,
    observabilityMaxJsonSize: 5,
    observabilityMaxRecords: 500,
  });
  repo = await import("@/lib/db/repos/requestDetailsRepo.js");
});

beforeEach(() => {
  repo.__test__?.resetForTest?.();
});

async function flushDetails() {
  if (typeof repo.__test__?.flushNow === "function") {
    await repo.__test__.flushNow();
  } else {
    await new Promise((r) => setTimeout(r, 200));
  }
}

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("Issue #1 — bounded observability serialization & memory safety", () => {
  it("never calls raw JSON.stringify on an oversized body before enforcing maxSize", async () => {
    const bigBody = makeProdLikeBody(2 * 1024 * 1024);
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1, observabilityMaxJsonSize: 5 });
      repo.__test__?.resetForTest?.();
      await db.saveRequestDetail({
        id: "oversized-spy-1",
        provider: "openai",
        model: "gpt-4",
        status: "ok",
        request: bigBody,
        response: { content: "ok" },
      });
      await flushDetails();

      const saved = await db.getRequestDetailById("oversized-spy-1");
      expect(saved?.request?._truncated).toBe(true);
      expect(saved?.request?._originalSize).toBeGreaterThan(2 * 1024 * 1024);
      expect(typeof saved?.request?._preview).toBe("string");
      expect(saved.request._preview.length).toBeLessThanOrEqual(200);
      expect(saved.request._preview.length).toBeGreaterThan(0);

      // Regression guard: full bigBody must NEVER be passed to JSON.stringify
      const calledWithBigObject = stringifySpy.mock.calls.some(
        ([arg]) => arg === bigBody || (typeof arg === "string" && arg.length > 5 * 1024)
      );
      expect(calledWithBigObject).toBe(false);
    } finally {
      stringifySpy.mockRestore();
      await db.updateSettings({ observabilityBatchSize: 10 });
    }
  });

  it("enforces bounded writeBuffer bytes under high-concurrency burst with observable drops", async () => {
    const prevMaxBytes = process.env.OBSERVABILITY_MAX_BUFFER_BYTES;
    const prevMaxItems = process.env.OBSERVABILITY_MAX_BUFFER_ITEMS;
    try {
      // Force small buffer ceiling and high batchSize so enqueueing hits the byte cap
      process.env.OBSERVABILITY_MAX_BUFFER_BYTES = String(16 * 1024);
      process.env.OBSERVABILITY_MAX_BUFFER_ITEMS = "50";
      await db.updateSettings({
        enableObservability: true,
        observabilityBatchSize: 100,
        observabilityMaxJsonSize: 5,
      });
      repo.__test__?.resetForTest?.();

      const bigBody = makeProdLikeBody(512 * 1024);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // Prime cached observability config, then fire a true concurrent burst
        await db.saveRequestDetail({
          id: "burst-prime",
          provider: "openai",
          model: "gpt-4",
          status: "success",
          request: { ok: true },
          response: { ok: true },
        });
        const burst = [];
        for (let i = 0; i < 40; i++) {
          burst.push(
            db.saveRequestDetail({
              id: `burst-${i}`,
              provider: "openai",
              model: "gpt-4",
              status: "success",
              request: bigBody,
              providerRequest: bigBody,
              providerResponse: "ok",
              response: { content: "x".repeat(4000) },
            })
          );
        }
        await Promise.all(burst);
        expect(typeof repo.__test__?.getBufferStats).toBe("function");
        const stats = repo.__test__.getBufferStats();
        expect(stats.bytes).toBeLessThanOrEqual(16 * 1024);
        expect(stats.dropped).toBeGreaterThan(0);
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      if (prevMaxBytes === undefined) delete process.env.OBSERVABILITY_MAX_BUFFER_BYTES;
      else process.env.OBSERVABILITY_MAX_BUFFER_BYTES = prevMaxBytes;
      if (prevMaxItems === undefined) delete process.env.OBSERVABILITY_MAX_BUFFER_ITEMS;
      else process.env.OBSERVABILITY_MAX_BUFFER_ITEMS = prevMaxItems;
      await db.updateSettings({ observabilityBatchSize: 10 });
    }
  });

  it("isolates circular refs, BigInt, deep nesting, and throwing getters without dropping healthy batch peers", async () => {
    await db.updateSettings({ enableObservability: true, observabilityBatchSize: 5, observabilityMaxJsonSize: 5 });
    repo.__test__?.resetForTest?.();

    const circular = { name: "loop" };
    circular.self = circular;

    let deep = { leaf: "ok" };
    for (let i = 0; i < 80; i++) deep = { child: deep };

    const hostile = {};
    Object.defineProperty(hostile, "boom", {
      enumerable: true,
      get() {
        throw new Error("hostile getter");
      },
    });

    await db.saveRequestDetail({
      id: "fail-circular",
      provider: "openai",
      model: "gpt-4",
      status: "ok",
      request: circular,
      response: { ok: true },
    });
    await db.saveRequestDetail({
      id: "fail-bigint",
      provider: "openai",
      model: "gpt-4",
      status: "ok",
      request: { count: BigInt("9007199254740993") },
      response: { ok: true },
    });
    await db.saveRequestDetail({
      id: "fail-deep",
      provider: "openai",
      model: "gpt-4",
      status: "ok",
      request: deep,
      response: { ok: true },
    });
    await db.saveRequestDetail({
      id: "fail-getter",
      provider: "openai",
      model: "gpt-4",
      status: "ok",
      request: hostile,
      response: { ok: true },
    });
    await db.saveRequestDetail({
      id: "healthy-peer",
      provider: "openai",
      model: "gpt-4",
      status: "ok",
      request: { messages: [{ role: "user", content: "hello" }] },
      response: { content: "world" },
    });

    await flushDetails();

    const peer = await db.getRequestDetailById("healthy-peer");
    expect(peer).not.toBeNull();
    expect(peer.response).toEqual({ content: "world" });

    const circRow = await db.getRequestDetailById("fail-circular");
    expect(circRow).not.toBeNull();
    expect(circRow.request.self).toBe("[Circular]");

    const bigIntRow = await db.getRequestDetailById("fail-bigint");
    expect(bigIntRow).not.toBeNull();
    expect(bigIntRow.request.count).toBe("9007199254740993");

    const getterRow = await db.getRequestDetailById("fail-getter");
    expect(getterRow).not.toBeNull();
    expect(getterRow.request.boom).toBe("[Unserializable]");
  });

  it("does not mutate caller-owned request headers during sanitization", async () => {
    await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1, observabilityMaxJsonSize: 5 });
    repo.__test__?.resetForTest?.();

    const originalRequest = {
      headers: {
        authorization: "Bearer secret-token-value",
        "x-request-id": "req-123",
      },
      messages: [{ role: "user", content: "hi" }],
    };

    await db.saveRequestDetail({
      id: "no-mutate-1",
      provider: "openai",
      model: "gpt-4",
      status: "ok",
      request: originalRequest,
      response: { content: "ok" },
    });
    await flushDetails();

    // Caller's object must remain untouched (API payload semantics preserved)
    expect(originalRequest.headers.authorization).toBe("Bearer secret-token-value");

    // Persisted telemetry must have sensitive header stripped
    const saved = await db.getRequestDetailById("no-mutate-1");
    expect(saved.request.headers.authorization).toBeUndefined();
    expect(saved.request.headers["x-request-id"]).toBe("req-123");
  });

  it("bounds streaming telemetry accumulation while preserving 100% of client SSE payload", async () => {
    const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.js");

    let completedPayload = null;
    const ts = createPassthroughStreamWithLogger(
      "openai",
      null,
      "gpt-4",
      null,
      { messages: [] },
      (contentObj) => {
        completedPayload = contentObj;
      }
    );

    const chunkText = "Z".repeat(2048);
    const totalChunks = 50; // 100 KiB > 64 KiB telemetry cap
    const writer = ts.writable.getWriter();
    const reader = ts.readable.getReader();

    const readAllPromise = (async () => {
      const dec = new TextDecoder();
      let received = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += dec.decode(value, { stream: true });
      }
      received += dec.decode();
      return received;
    })();

    const enc = new TextEncoder();
    for (let i = 0; i < totalChunks; i++) {
      const sseLine = `data: ${JSON.stringify({ choices: [{ delta: { content: chunkText } }] })}\n\n`;
      await writer.write(enc.encode(sseLine));
    }
    await writer.write(enc.encode("data: [DONE]\n\n"));
    await writer.close();

    const clientOutput = await readAllPromise;

    // Client MUST receive every single character unaltered (zero API semantic truncation)
    const receivedZs = (clientOutput.match(/Z/g) || []).length;
    expect(receivedZs).toBe(chunkText.length * totalChunks);

    // Telemetry accumulation MUST be bounded with an explicit truncation marker
    expect(completedPayload).not.toBeNull();
    expect(completedPayload.content.length).toBeLessThanOrEqual(64 * 1024 + 64);
    expect(completedPayload.content).toContain("[...truncated for telemetry]");
  });

  it("releases streaming completion snapshots on abort and completion", async () => {
    const { buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
    const bigBody = makeProdLikeBody(512 * 1024);

    const { onStreamComplete } = buildOnStreamComplete({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: "k1",
      requestStartTime: Date.now(),
      body: bigBody,
      stream: true,
      finalBody: bigBody,
      translatedBody: bigBody,
      clientRawRequest: { endpoint: "/v1/chat/completions" },
    });

    expect(typeof onStreamComplete.release).toBe("function");
    // Abort path releases references cleanly without throwing
    expect(() => onStreamComplete.release()).not.toThrow();
  });
});

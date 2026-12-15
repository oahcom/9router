import { describe, expect, it } from "vitest";
import { parseRateLimitHeaders, parseUpstreamError, unavailableResponse } from "../../open-sse/utils/error.js";
import { upstreamResponseHeaders } from "../../open-sse/utils/upstreamHeaders.js";

describe("rate-limit header parsing", () => {
  it("parses Retry-After delta seconds", () => {
    const now = 1_800_000_000_000;
    const parsed = parseRateLimitHeaders(new Headers({ "retry-after": "90" }), now);
    expect(parsed).toEqual({ retryAfterMs: 90_000, hasRetryAfter: true, resetsAtMs: now + 90_000 });
  });

  it("parses Retry-After HTTP-date", () => {
    const now = 1_800_000_000_000;
    const deadline = now + 120_000;
    const parsed = parseRateLimitHeaders(
      new Headers({ "retry-after": new Date(deadline).toUTCString() }),
      now
    );
    expect(parsed.retryAfterMs).toBeGreaterThanOrEqual(119_000);
    expect(parsed.retryAfterMs).toBeLessThanOrEqual(120_000);
    expect(parsed.resetsAtMs).toBe(deadline);
  });

  it("parses X-RateLimit-Reset and uses the later of both deadlines", () => {
    const now = 1_800_000_000_000;
    const resetAtMs = now + 180_000;
    const parsed = parseRateLimitHeaders(
      new Headers({
        "retry-after": "60",
        "x-ratelimit-reset": String(resetAtMs / 1000),
      }),
      now
    );
    expect(parsed.retryAfterMs).toBe(180_000);
    expect(parsed.resetsAtMs).toBe(resetAtMs);
  });

  it("attaches header-derived reset metadata to generic upstream errors", async () => {
    const resetAtMs = Date.now() + 60_000;
    const response = new Response(JSON.stringify({ error: { message: "rate limited" } }), {
      status: 429,
      headers: { "x-ratelimit-reset": String(Math.ceil(resetAtMs / 1000)) },
    });
    const parsed = await parseUpstreamError(response);
    expect(parsed.statusCode).toBe(429);
    expect(parsed.resetsAtMs).toBeGreaterThanOrEqual(resetAtMs);
  });

  it("does not treat a permission 403 reset header as a rate-limit deadline", async () => {
    const response = new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
      status: 403,
      headers: { "retry-after": "60", "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1800000090" },
    });
    const parsed = await parseUpstreamError(response);
    expect(parsed.statusCode).toBe(403);
    expect(parsed.resetsAtMs).toBeUndefined();
  });

  it("preserves the reset deadline for a rate-limited secondary 403", async () => {
    const now = Date.now();
    const response = new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
      status: 403,
      headers: { "retry-after": "60", "x-ratelimit-reset": String(Math.ceil((now + 120_000) / 1000)) },
    });
    const parsed = await parseUpstreamError(response);
    expect(parsed.statusCode).toBe(403);
    expect(parsed.resetsAtMs).toBeGreaterThanOrEqual(now + 119_000);
  });

  it("preserves the reset deadline for a GitHub REST 403 with X-RateLimit-Remaining: 0", async () => {
    const resetAtMs = Date.now() + 90_000;
    const response = new Response(JSON.stringify({ message: "Forbidden" }), {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil(resetAtMs / 1000)),
      },
    });
    const parsed = await parseUpstreamError(response);
    expect(parsed.statusCode).toBe(403);
    expect(parsed.resetsAtMs).toBeGreaterThanOrEqual(resetAtMs);
  });

  it("does not turn an explicit null executor reset into epoch zero", async () => {
    const response = new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
    const parsed = await parseUpstreamError(response, { parseError: () => ({ message: "unauthorized", resetsAtMs: null }) });
    expect(parsed.resetsAtMs).toBeUndefined();
  });

  it("forwards GitHub rate-limit headers to the client", () => {
    const headers = upstreamResponseHeaders(new Headers({
      "retry-after": "90",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1800000090",
      "x-request-id": "not-forwarded",
    }));
    expect(headers).toEqual({
      "retry-after": "90",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1800000090",
    });
  });

  it("preserves GitHub rate-limit headers on all-accounts-locked unavailable responses", () => {
    const retryAt = new Date(Date.now() + 45_000).toISOString();
    const res = unavailableResponse(
      503,
      "[github/gpt-4o] rate limited",
      retryAt,
      "reset after 45s",
      upstreamResponseHeaders(new Headers({
        "retry-after": "12",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1800000090",
      })),
    );
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(44);
    expect(res.headers.get("x-ratelimit-limit")).toBe("5000");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(res.headers.get("x-ratelimit-reset")).toBe("1800000090");
  });
});

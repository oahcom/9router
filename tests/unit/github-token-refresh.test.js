import { beforeEach, describe, expect, it, vi } from "vitest";

const { proxyAwareFetchMock } = vi.hoisted(() => ({
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: proxyAwareFetchMock,
}));

import { GithubExecutor } from "../../open-sse/executors/github.js";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function credentials(overrides = {}) {
  return {
    accessToken: "github-access-old",
    refreshToken: "github-refresh-old",
    copilotToken: "copilot-token-old",
    copilotTokenExpiresAt: "2026-11-29T00:00:00.000Z",
    providerSpecificData: {
      plan: "individual",
      copilotToken: "copilot-token-old",
      copilotTokenExpiresAt: "2026-11-29T00:00:00.000Z",
    },
    ...overrides,
  };
}

describe("GitHub Copilot credential refresh", () => {
  beforeEach(() => {
    proxyAwareFetchMock.mockReset();
  });

  it("blocks a Copilot 429, preserves rate-limit metadata, and clears the stale Copilot token", async () => {
    const resetAt = Math.ceil((Date.now() + 90_000) / 1000);
    proxyAwareFetchMock.mockResolvedValueOnce(jsonResponse(
      { message: "API rate limit exceeded" },
      429,
      { "retry-after": "90", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) }
    ));

    const result = await new GithubExecutor().refreshCredentials(credentials(), { error: vi.fn(), info: vi.fn() });

    expect(result.kind).toBe("token_refresh_blocked");
    expect(result.refreshComplete).toBe(false);
    expect(result.failure).toMatchObject({
      status: 429,
      upstreamStatus: 429,
      rateLimited: true,
      retryAfterMs: expect.any(Number),
      body: JSON.stringify({ message: "API rate limit exceeded" }),
      headers: {
        "retry-after": "90",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAt),
      },
    });
    expect(result.failure.retryAfterMs).toBeGreaterThanOrEqual(90_000);
    expect(result.failure.retryAfterMs).toBeLessThan(91_000);
    expect(result.credentials).toMatchObject({
      accessToken: "github-access-old",
      refreshToken: "github-refresh-old",
      copilotToken: null,
      copilotTokenExpiresAt: null,
      providerSpecificData: {
        plan: "individual",
        copilotToken: null,
        copilotTokenExpiresAt: null,
      },
    });
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses the account-bound proxy for every OAuth and Copilot token exchange", async () => {
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.example:8080",
      connectionNoProxy: "localhost",
      vercelRelayUrl: "https://relay.example",
      proxyPoolId: "pool-github",
      strictProxy: true,
    };
    proxyAwareFetchMock
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, 401))
      .mockResolvedValueOnce(jsonResponse({ access_token: "github-access-new", refresh_token: "github-refresh-new" }))
      .mockResolvedValueOnce(jsonResponse({ token: "copilot-token-new", expires_at: "2026-11-30T00:00:00.000Z" }));

    await new GithubExecutor().refreshCredentials(credentials(), { error: vi.fn(), info: vi.fn() }, proxyOptions);

    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(3);
    for (const call of proxyAwareFetchMock.mock.calls) {
      expect(call[2]).toEqual(proxyOptions);
    }
  });

  it("persists a rotated GitHub OAuth pair when the subsequent Copilot refresh is rate-limited", async () => {
    proxyAwareFetchMock
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, 401))
      .mockResolvedValueOnce(jsonResponse({
        access_token: "github-access-new",
        refresh_token: "github-refresh-new",
        expires_in: 28800,
      }))
      .mockResolvedValueOnce(jsonResponse(
        { message: "API rate limit exceeded" },
        429,
        { "retry-after": "120", "x-ratelimit-remaining": "0" }
      ));

    const result = await new GithubExecutor().refreshCredentials(credentials(), { error: vi.fn(), info: vi.fn() });

    expect(result.kind).toBe("token_refresh_blocked");
    expect(result.failure).toMatchObject({ status: 429, rateLimited: true, retryAfterMs: 120_000 });
    expect(result.credentials).toMatchObject({
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      expiresIn: 28800,
      copilotToken: null,
      providerSpecificData: {
        plan: "individual",
        copilotToken: null,
        copilotTokenExpiresAt: null,
      },
    });
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(3);
  });

  it("returns a complete credential set only when both OAuth and Copilot refresh succeed", async () => {
    proxyAwareFetchMock
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, 401))
      .mockResolvedValueOnce(jsonResponse({
        access_token: "github-access-new",
        refresh_token: "github-refresh-new",
        expires_in: 28800,
      }))
      .mockResolvedValueOnce(jsonResponse({
        token: "copilot-token-new",
        expires_at: "2026-11-30T00:00:00.000Z",
      }));

    const result = await new GithubExecutor().refreshCredentials(credentials(), { error: vi.fn(), info: vi.fn() });

    expect(result).toMatchObject({
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      copilotToken: "copilot-token-new",
      copilotTokenExpiresAt: "2026-11-30T00:00:00.000Z",
    });
    expect(result.kind).toBeUndefined();
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops when the GitHub OAuth refresh endpoint itself is rate-limited", async () => {
    proxyAwareFetchMock
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, 401))
      .mockResolvedValueOnce(jsonResponse(
        { message: "API rate limit exceeded" },
        403,
        { "retry-after": "75", "x-ratelimit-remaining": "0" }
      ));

    const result = await new GithubExecutor().refreshCredentials(credentials(), { error: vi.fn(), info: vi.fn() });

    expect(result.kind).toBe("token_refresh_blocked");
    expect(result.failure).toMatchObject({
      status: 429,
      upstreamStatus: 403,
      rateLimited: true,
      retryAfterMs: 75_000,
      body: JSON.stringify({ message: "API rate limit exceeded" }),
    });
    expect(result.credentials).toMatchObject({
      accessToken: "github-access-old",
      refreshToken: "github-refresh-old",
      copilotToken: null,
    });
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not misclassify a permission 403 as a rate limit", async () => {
    proxyAwareFetchMock.mockResolvedValueOnce(jsonResponse(
      { message: "Resource not accessible by integration" },
      403,
      { "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1800000090" }
    ));

    const result = await new GithubExecutor().refreshCredentials(
      credentials({ refreshToken: null }),
      { error: vi.fn(), info: vi.fn() }
    );

    expect(result.kind).toBe("token_refresh_blocked");
    expect(result.failure).toMatchObject({ status: 403, rateLimited: false });
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a Copilot 429 by falling back to GitHub OAuth refresh", async () => {
    proxyAwareFetchMock.mockResolvedValueOnce(jsonResponse(
      { message: "You have exceeded a secondary rate limit" },
      403,
      { "retry-after": "60" }
    ));

    const result = await new GithubExecutor().refreshCredentials(credentials(), { error: vi.fn(), info: vi.fn() });

    expect(result.kind).toBe("token_refresh_blocked");
    expect(result.failure).toMatchObject({ status: 429, rateLimited: true });
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(1);
  });
});

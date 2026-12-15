import { beforeEach, describe, expect, it, vi } from "vitest";

const { githubRefreshMock, getProviderConnectionByIdMock, refreshProviderCredentialsMock, resolveProxyConfigMock, shouldRefreshCredentialsMock, updateProviderConnectionMock } = vi.hoisted(() => ({
  githubRefreshMock: vi.fn(),
  getProviderConnectionByIdMock: vi.fn(),
  refreshProviderCredentialsMock: vi.fn(),
  resolveProxyConfigMock: vi.fn(async (data) => ({
    connectionProxyEnabled: data.connectionProxyEnabled === true,
    connectionProxyUrl: data.connectionProxyUrl || "",
    connectionNoProxy: data.connectionNoProxy || "",
    vercelRelayUrl: data.vercelRelayUrl || "",
    proxyPoolId: data.proxyPoolId || null,
    strictProxy: data.strictProxy === true,
  })),
  shouldRefreshCredentialsMock: vi.fn(() => false),
  updateProviderConnectionMock: vi.fn(),
}));

vi.mock("../../src/lib/localDb.js", () => ({
  getProviderConnectionById: getProviderConnectionByIdMock,
  updateProviderConnection: updateProviderConnectionMock,
}));

vi.mock("open-sse/executors/github.js", () => ({
  GithubExecutor: class {
    refreshCredentials(...args) { return githubRefreshMock(...args); }
  },
}));

vi.mock("open-sse/services/oauthCredentialManager.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    refreshProviderCredentials: refreshProviderCredentialsMock,
    shouldRefreshCredentials: shouldRefreshCredentialsMock,
  };
});

vi.mock("open-sse/services/projectId.js", () => ({
  getProjectIdForConnection: vi.fn(),
  invalidateProjectId: vi.fn(),
  removeConnection: vi.fn(),
}));

vi.mock("../../src/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: resolveProxyConfigMock,
}));

import { checkAndRefreshToken, updateProviderCredentials } from "../../src/sse/services/tokenRefresh.js";

describe("partial GitHub credential persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateProviderConnectionMock.mockResolvedValue(true);
    getProviderConnectionByIdMock.mockResolvedValue(null);
    shouldRefreshCredentialsMock.mockReturnValue(false);
    githubRefreshMock.mockReset();
    refreshProviderCredentialsMock.mockReset();
    resolveProxyConfigMock.mockClear();
  });

  it("persists rotated OAuth tokens and explicit nulls that clear the stale Copilot token", async () => {
    const persisted = await updateProviderCredentials("github-connection-1", {
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      providerSpecificData: {
        copilotToken: null,
        copilotTokenExpiresAt: null,
      },
      existingProviderSpecificData: {
        plan: "individual",
        copilotToken: "copilot-token-old",
        copilotTokenExpiresAt: "2026-11-29T00:00:00.000Z",
      },
    });

    expect(persisted).toBe(true);
    expect(updateProviderConnectionMock).toHaveBeenCalledWith("github-connection-1", {
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      providerSpecificData: {
        plan: "individual",
        copilotToken: null,
        copilotTokenExpiresAt: null,
      },
    });
  });

  it("short-circuits proactive Copilot refresh 429 and persists rotated OAuth credentials", async () => {
    const resetAtMs = Date.now() + 90_000;
    const partial = {
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      copilotToken: null,
      copilotTokenExpiresAt: null,
      providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
    };
    githubRefreshMock.mockResolvedValueOnce({
      kind: "token_refresh_blocked",
      refreshComplete: false,
      credentials: partial,
      failure: {
        status: 429,
        rateLimited: true,
        resetsAtMs: resetAtMs,
        headers: { "retry-after": "90", "x-ratelimit-remaining": "0" },
        message: "GitHub Copilot token refresh rate-limited",
      },
    });

    const result = await checkAndRefreshToken("github", {
      connectionId: "github-connection-1",
      accessToken: "github-access-old",
      refreshToken: "github-refresh-old",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      providerSpecificData: {
        plan: "individual",
        copilotToken: "copilot-token-old",
        copilotTokenExpiresAt: 0,
      },
    });

    expect(githubRefreshMock).toHaveBeenCalledTimes(1);
    expect(refreshProviderCredentialsMock).not.toHaveBeenCalled();
    expect(result._tokenRefreshBlocked).toMatchObject({ status: 429, rateLimited: true, resetsAtMs: resetAtMs });
    expect(result.accessToken).toBe("github-access-new");
    expect(result.refreshToken).toBe("github-refresh-new");
    expect(result.providerSpecificData.copilotToken).toBeNull();
    expect(updateProviderConnectionMock).toHaveBeenCalledWith("github-connection-1", expect.objectContaining({
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      providerSpecificData: expect.objectContaining({ copilotToken: null, copilotTokenExpiresAt: null }),
    }));
  });

  it("uses the connection's resolved proxy for proactive GitHub OAuth/Copilot refresh", async () => {
    githubRefreshMock.mockResolvedValueOnce({
      kind: "token_refresh_blocked",
      refreshComplete: false,
      credentials: {
        accessToken: "github-access",
        refreshToken: "github-refresh",
        providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
      },
      failure: { status: 429, rateLimited: true, headers: { "retry-after": "60" }, resetsAtMs: Date.now() + 60_000 },
    });

    await checkAndRefreshToken("github", {
      connectionId: "github-connection-1",
      accessToken: "github-access",
      refreshToken: "github-refresh",
      providerSpecificData: {
        proxyPoolId: "pool-github",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://proxy.example:8080",
        connectionNoProxy: "localhost",
        vercelRelayUrl: "https://relay.example",
        strictProxy: true,
      },
    });

    expect(resolveProxyConfigMock).toHaveBeenCalledWith(expect.objectContaining({ proxyPoolId: "pool-github" }));
    expect(githubRefreshMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://proxy.example:8080",
        connectionNoProxy: "localhost",
        vercelRelayUrl: "https://relay.example",
        proxyPoolId: "pool-github",
        strictProxy: true,
      }),
    );
  });

  it("serializes concurrent proactive GitHub refreshes for the same connection", async () => {
    githubRefreshMock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        kind: "token_refresh_blocked",
        refreshComplete: false,
        credentials: {
          accessToken: "github-access-new",
          refreshToken: "github-refresh-new",
          providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
        },
        failure: { status: 429, rateLimited: true, resetsAtMs: Date.now() + 60_000, headers: { "retry-after": "60" } },
      };
    });
    const credentials = {
      connectionId: "github-connection-concurrent",
      accessToken: "github-access-old",
      refreshToken: "github-refresh-old",
      providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
    };

    const [first, second] = await Promise.all([
      checkAndRefreshToken("github", credentials),
      checkAndRefreshToken("github", credentials),
    ]);

    expect(githubRefreshMock).toHaveBeenCalledTimes(1);
    expect(updateProviderConnectionMock).toHaveBeenCalledTimes(1);
    expect(first._tokenRefreshBlocked).toMatchObject({ status: 429, rateLimited: true });
    expect(second._tokenRefreshBlocked).toMatchObject({ status: 429, rateLimited: true });
    expect(first.refreshToken).toBe("github-refresh-new");
    expect(second.refreshToken).toBe("github-refresh-new");
  });

  it("retries a transient DB failure after OAuth rotation before returning blocked", async () => {
    updateProviderConnectionMock.mockReset();
    updateProviderConnectionMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    githubRefreshMock.mockResolvedValueOnce({
      kind: "token_refresh_blocked",
      refreshComplete: false,
      credentials: {
        accessToken: "github-access-new",
        refreshToken: "github-refresh-new",
        providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
      },
      failure: { status: 429, rateLimited: true, resetsAtMs: Date.now() + 60_000, headers: { "retry-after": "60" } },
    });

    const result = await checkAndRefreshToken("github", {
      connectionId: "github-connection-retry",
      accessToken: "github-access-old",
      refreshToken: "github-refresh-old",
      providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
    });

    expect(updateProviderConnectionMock).toHaveBeenCalledTimes(2);
    expect(result._tokenRefreshBlocked).toMatchObject({ status: 429, rateLimited: true });
    expect(updateProviderConnectionMock.mock.calls[1][1]).toEqual(expect.objectContaining({
      accessToken: "github-access-new",
      refreshToken: "github-refresh-new",
      lastRefreshAt: expect.any(String),
    }));
  });

  it("fails closed after all DB persistence retries fail following OAuth rotation", async () => {
    updateProviderConnectionMock.mockReset();
    updateProviderConnectionMock.mockResolvedValue(false);
    githubRefreshMock.mockResolvedValueOnce({
      kind: "token_refresh_blocked",
      refreshComplete: false,
      credentials: {
        accessToken: "github-access-new",
        refreshToken: "github-refresh-new",
        providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
      },
      failure: { status: 429, rateLimited: true, resetsAtMs: Date.now() + 60_000, headers: { "retry-after": "60" } },
    });

    const result = await checkAndRefreshToken("github", {
      connectionId: "github-connection-write-failure",
      accessToken: "github-access-old",
      refreshToken: "github-refresh-old",
      providerSpecificData: { copilotToken: null, copilotTokenExpiresAt: null },
    });

    expect(updateProviderConnectionMock).toHaveBeenCalledTimes(3);
    expect(result.accessToken).toBe("github-access-new");
    expect(result.refreshToken).toBe("github-refresh-new");
    expect(result._tokenRefreshBlocked).toMatchObject({
      status: 503,
      rateLimited: false,
      message: expect.stringContaining("could not be persisted after retries"),
    });
  });

  it("parses ISO Copilot expiry timestamps instead of treating them as epoch seconds", async () => {
    const result = await checkAndRefreshToken("github", {
      connectionId: "github-connection-1",
      accessToken: "github-access",
      refreshToken: "github-refresh",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      providerSpecificData: {
        copilotToken: "copilot-token-valid",
        copilotTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    });

    expect(githubRefreshMock).not.toHaveBeenCalled();
    expect(result._tokenRefreshBlocked).toBeUndefined();
  });

});

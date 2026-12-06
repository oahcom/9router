import { beforeEach, describe, expect, it, vi } from "vitest";

const authMocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  getProviderConnections: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
}));

const execMocks = vi.hoisted(() => {
  process.env.EGRESS_PROBE_MODE = "off";
  process.env.OPENCODE_TRANSPORT = "off";
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  return {
    fetchMock: vi.fn(),
    rotateMock: vi.fn(),
    enabledMock: vi.fn(() => true),
    bumpMock: vi.fn(),
    cooldownMock: vi.fn(),
    egressMock: vi.fn(async () => ({ egress: null, since: null })),
  };
});

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: authMocks.getProviderConnections,
  getSettings: authMocks.getSettings,
  getProxyPools: authMocks.getProxyPools,
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: authMocks.resolveConnectionProxyConfig,
  pickProxyPoolId: authMocks.pickProxyPoolId,
}));

vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {
    opencode: { noAuth: true },
    "free-rotating": { noAuth: true },
  },
  resolveProviderId: (provider) => (provider === "oc" ? "opencode" : provider),
}));

vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: execMocks.fetchMock,
  clearProxyDispatchers: vi.fn(),
  default: execMocks.fetchMock,
}));

vi.mock("../../open-sse/utils/opencodeTransport.js", () => ({
  bumpTransportGeneration: execMocks.bumpMock,
  fetchViaTransport: vi.fn(async () => null),
  resetTransport: vi.fn(),
}));

vi.mock("../../open-sse/utils/asipRotate.js", () => ({
  rotateEgress: execMocks.rotateMock,
  asipRotationEnabled: execMocks.enabledMock,
  asipEgressForPort: execMocks.egressMock,
  markAsipProxyCooling: execMocks.cooldownMock,
  isAsipProxyCooling: () => false,
  currentAsipEgress: () => null,
  currentAsipEgressSince: () => null,
}));

const { getProviderCredentials } = await import("@/sse/services/auth.js");
const { getExecutor } = await import("../../open-sse/executors/index.js");

function stall503(failure = "header-timeout") {
  return new Response(
    JSON.stringify({ error: { type: "TransportStall", message: "upstream header timeout" } }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "x-transport-error-type": "synthetic",
        "x-transport-failure": failure,
      },
    },
  );
}

function ok200() {
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}

describe("auth.js opencode ASIP gate isolation", () => {
  const MIXED_POOLS = [
    { id: "p-7890", proxyUrl: "http://127.0.0.1:7890", isActive: true, testStatus: "error" },
    { id: "p-7892", proxyUrl: "http://127.0.0.1:7892", isActive: true, testStatus: "error" },
    { id: "p-7895", proxyUrl: "http://127.0.0.1:7895", isActive: true, testStatus: "unknown" },
    { id: "p-7000", proxyUrl: "http://127.0.0.1:7000", isActive: true, testStatus: "error" },
    { id: "p-6696", proxyUrl: "http://127.0.0.1:6696", isActive: true, testStatus: "active" },
    { id: "p-lan", proxyUrl: "http://192.168.100.104:7890", isActive: true, testStatus: "active" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    authMocks.getProxyPools.mockResolvedValue(MIXED_POOLS);
    authMocks.getProviderConnections.mockResolvedValue([]);
    authMocks.pickProxyPoolId.mockImplementation((ids) => ids[0] || null);
  });

  it("keeps ASIP gates even when testStatus is error, and excludes non-ASIP ports for opencode", async () => {
    authMocks.getSettings.mockResolvedValue({
      providerStrategies: {
        opencode: { rotateStrategy: "round-robin" },
      },
    });
    authMocks.resolveConnectionProxyConfig.mockImplementation(async ({ proxyPoolId }) => ({
      proxyPoolId,
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:7890",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    }));

    const creds = await getProviderCredentials("opencode");

    expect(authMocks.pickProxyPoolId).toHaveBeenCalledWith(
      ["p-7890", "p-7892", "p-7895"],
      "round-robin",
      "opencode",
    );
    expect(creds.providerSpecificData.connectionProxyPoolId).toBe("p-7890");
  });

  it("sanitizes stale non-ASIP proxyPoolId when opencode rotateStrategy is none", async () => {
    authMocks.getSettings.mockResolvedValue({
      providerStrategies: {
        opencode: { rotateStrategy: "none", proxyPoolId: "p-7000" },
      },
    });
    authMocks.resolveConnectionProxyConfig.mockResolvedValue({
      proxyPoolId: "p-7000",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:7000",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    });

    const creds = await getProviderCredentials("opencode");

    expect(creds.providerSpecificData.connectionProxyEnabled).toBe(false);
    expect(creds.providerSpecificData.connectionProxyUrl).toBe("");
    expect(creds.providerSpecificData.connectionProxyPoolId).toBeNull();
  });

  it("does not restrict non-opencode free providers from using custom pools", async () => {
    authMocks.getSettings.mockResolvedValue({
      providerStrategies: {
        "free-rotating": { rotateStrategy: "round-robin" },
      },
    });
    authMocks.resolveConnectionProxyConfig.mockResolvedValue({
      proxyPoolId: "p-7890",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:7890",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    });

    await getProviderCredentials("free-rotating");

    expect(authMocks.pickProxyPoolId).toHaveBeenCalledWith(
      ["p-7890", "p-7892", "p-7895", "p-7000", "p-6696", "p-lan"],
      "round-robin",
      "free-rotating",
    );
  });
});

describe("opencode.js retryOnceAfterStall non-ASIP port guard", () => {
  beforeEach(() => {
    execMocks.fetchMock.mockReset();
    execMocks.rotateMock.mockReset();
    execMocks.enabledMock.mockReset();
    execMocks.enabledMock.mockReturnValue(true);
  });

  function makeArgs(proxyUrl) {
    return {
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "hi" }], tools: [] },
      stream: false,
      credentials: { rawHeaders: {} },
      clientTool: "claude",
      proxyOptions: { url: proxyUrl, enabled: true },
      providerSessionId: "conv-iso-1",
      log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      reqId: "iso-1",
      usedCredentials: {},
    };
  }

  it("skips replay when current proxy is non-ASIP and no switchToUrl is returned", async () => {
    execMocks.rotateMock.mockResolvedValueOnce({
      switched: false,
      switchedAt: 0,
      reason: "no_healthy_slot",
      switchToUrl: null,
      restartRequired: false,
    });
    const executor = getExecutor("opencode");
    const out = await executor.retryOnceAfterStall(
      { response: stall503() },
      makeArgs("http://127.0.0.1:7000"),
      { requestStartedAt: Date.now(), proxyUrl: "http://127.0.0.1:7000" },
    );

    expect(out).toBeNull();
    expect(execMocks.fetchMock).not.toHaveBeenCalled();
  });

  it("replays when current proxy is non-ASIP but daemon provides a valid ASIP switchToUrl", async () => {
    execMocks.rotateMock.mockResolvedValueOnce({
      switched: true,
      switchedAt: Date.now(),
      reason: "ok",
      switchToUrl: "http://127.0.0.1:7892",
      switchToEgress: "ord-ip",
      restartRequired: false,
    });
    execMocks.fetchMock.mockResolvedValueOnce(ok200());
    const executor = getExecutor("opencode");
    const out = await executor.retryOnceAfterStall(
      { response: stall503() },
      makeArgs("http://127.0.0.1:6696"),
      { requestStartedAt: Date.now(), proxyUrl: "http://127.0.0.1:6696" },
    );

    expect(out?.response?.status).toBe(200);
    expect(execMocks.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still replays once on fresh connection when current proxy is a valid ASIP port", async () => {
    execMocks.rotateMock.mockResolvedValueOnce({
      switched: false,
      switchedAt: 0,
      reason: "line_ok",
      switchToUrl: null,
      restartRequired: false,
    });
    execMocks.fetchMock.mockResolvedValueOnce(ok200());
    const executor = getExecutor("opencode");
    const out = await executor.retryOnceAfterStall(
      { response: stall503() },
      makeArgs("http://127.0.0.1:7895"),
      { requestStartedAt: Date.now(), proxyUrl: "http://127.0.0.1:7895" },
    );

    expect(out?.response?.status).toBe(200);
    expect(execMocks.fetchMock).toHaveBeenCalledTimes(1);
  });
});

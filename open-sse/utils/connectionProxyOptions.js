/** Build the proxy options consumed by proxyAwareFetch from resolved connection settings. */
export function connectionProxyOptions(providerSpecificData = {}) {
  return {
    connectionProxyEnabled: providerSpecificData.connectionProxyEnabled === true,
    connectionProxyUrl: providerSpecificData.connectionProxyUrl || "",
    connectionNoProxy: providerSpecificData.connectionNoProxy || "",
    vercelRelayUrl: providerSpecificData.vercelRelayUrl || "",
    proxyPoolId: providerSpecificData.connectionProxyPoolId || providerSpecificData.proxyPoolId || null,
    strictProxy: providerSpecificData.strictProxy === true,
  };
}

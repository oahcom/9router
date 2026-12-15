import { createErrorResult, createTokenRefreshBlockedResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { getExecutor } from "../executors/index.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { getEmbeddingAdapter } from "./embeddingProviders/index.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { connectionProxyOptions } from "../utils/connectionProxyOptions.js";

/**
 * Core embeddings handler — orchestrator only. Provider-specific URL/headers/body/normalize
 * live in `./embeddingProviders/{id}.js`.
 *
 * @returns {Promise<{ success: boolean, response: Response, status?: number, error?: string }>}
 */
export async function handleEmbeddingsCore({
  body,
  modelInfo,
  credentials,
  log,
  onCredentialsRefreshed,
  refreshGitHubCredentials,
  onRequestSuccess,
}) {
  const { provider, model } = modelInfo;

  // Validate input
  const input = body.input;
  if (!input) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: input");
  }
  if (typeof input !== "string" && !Array.isArray(input)) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "input must be a string or array of strings");
  }

  const adapter = getEmbeddingAdapter(provider);
  if (!adapter) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support embeddings.`
    );
  }

  if (credentials?._tokenRefreshBlocked) {
    return createTokenRefreshBlockedResult(credentials._tokenRefreshBlocked);
  }

  const ctx = { input };
  // buildUrl/buildHeaders/buildBody were called bare. An adapter that rejects a
  // misconfigured connection — selfhosted-embedding throws when no baseUrl is set
  // rather than silently falling back to api.openai.com — would have escaped this
  // function uncaught, surfacing as a 500 or a request that never settles. A
  // configuration mistake is a 400 with the reason in it.
  let url, headers, requestBody;
  try {
    url = adapter.buildUrl(model, credentials, ctx);
    headers = adapter.buildHeaders(credentials, ctx);
    requestBody = adapter.buildBody(model, {
      input,
      encoding_format: body.encoding_format || "float",
      dimensions: body.dimensions,
    });
  } catch (error) {
    log?.debug?.("EMBEDDINGS", `Request build failed: ${error.message}`);
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, `[${provider}/${model}] ${error.message}`);
  }

  log?.debug?.("EMBEDDINGS", `${provider.toUpperCase()} | ${model} | input_type=${Array.isArray(input) ? `array[${input.length}]` : "string"}`);

  let providerResponse;
  try {
    providerResponse = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      ...(typeof AbortSignal?.timeout === "function"
        ? { signal: AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS) }
        : {}),
    });
  } catch (error) {
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    log?.debug?.("EMBEDDINGS", `Fetch error: ${errMsg}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Handle 401/403 — GitHub uses the shared persisted refresh transaction.
  const executor = getExecutor(provider);
  if (!executor?.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    if (provider === "github") {
      if (typeof refreshGitHubCredentials !== "function") {
        return createErrorResult(HTTP_STATUS.SERVICE_UNAVAILABLE, "GitHub credential refresh transaction is unavailable");
      }
      let outcome = await refreshGitHubCredentials();
      if (!outcome.attempted && !outcome.refreshed && !outcome.blocked) outcome = await refreshGitHubCredentials();
      if (outcome.blocked) {
        Object.assign(credentials, outcome.credentials || {});
        return createTokenRefreshBlockedResult(outcome.failure || {});
      }
      if (!outcome.refreshed) {
        return createErrorResult(HTTP_STATUS.SERVICE_UNAVAILABLE, "GitHub credential refresh did not produce reusable credentials");
      }
      Object.assign(credentials, outcome.credentials || {});
      try {
        const retryHeaders = adapter.buildHeaders(credentials, ctx);
        const retryUrl = adapter.buildUrl(model, credentials, ctx);
        providerResponse = await fetch(retryUrl, {
          method: "POST",
          headers: retryHeaders,
          body: JSON.stringify(requestBody),
        });
      } catch {
        log?.warn?.("TOKEN", "GITHUB | embeddings retry after refresh failed");
      }
    } else {
      const newCredentials = await refreshWithRetry(
        () => executor.refreshCredentials(credentials, log, connectionProxyOptions(credentials?.providerSpecificData)),
        3,
        log
      );
      if (newCredentials?.kind === "token_refresh_blocked" || newCredentials?.refreshComplete === false) {
        const partialCredentials = newCredentials.credentials || {};
        if (Object.keys(partialCredentials).length > 0) {
          if (typeof onCredentialsRefreshed !== "function") {
            return createTokenRefreshBlockedResult({
              ...(newCredentials.failure || {}),
              message: "Partially refreshed credentials could not be persisted",
            });
          }
          try {
            const persisted = await onCredentialsRefreshed({ ...partialCredentials, refreshComplete: false });
            if (persisted === false) throw new Error("credential persistence returned false");
          } catch (error) {
            log?.warn?.("TOKEN", `EMBEDDINGS | partial credential persistence failed: ${error.message}`);
            return createTokenRefreshBlockedResult({
              ...(newCredentials.failure || {}),
              message: "Partially refreshed credentials could not be persisted",
            });
          }
          Object.assign(credentials, partialCredentials);
        }
        return createTokenRefreshBlockedResult(newCredentials.failure || {});
      }
      if (newCredentials?.accessToken || newCredentials?.apiKey) {
        log?.info?.("TOKEN", `${provider.toUpperCase()} | refreshed for embeddings`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) await onCredentialsRefreshed(newCredentials);
        try {
          const retryHeaders = adapter.buildHeaders(credentials, ctx);
          const retryUrl = adapter.buildUrl(model, credentials, ctx);
          providerResponse = await fetch(retryUrl, {
            method: "POST",
            headers: retryHeaders,
            body: JSON.stringify(requestBody),
          });
        } catch {
          log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`);
        }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed for embeddings`);
      }
    }
  }

  if (!providerResponse.ok) {
    const { statusCode, message, resetsAtMs } = await parseUpstreamError(providerResponse);
    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    log?.debug?.("EMBEDDINGS", `Provider error: ${errMsg}`);
    return createErrorResult(statusCode, errMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers));
  }

  let responseBody;
  try {
    responseBody = await providerResponse.json();
  } catch {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
  }

  if (onRequestSuccess) await onRequestSuccess();

  const normalized = adapter.normalize(responseBody, model);
  log?.debug?.("EMBEDDINGS", `Success | usage=${JSON.stringify(normalized.usage || {})}`);

  return {
    success: true,
    usage: normalized.usage || null,
    response: new Response(JSON.stringify(normalized), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}
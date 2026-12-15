import { ERROR_TYPES, DEFAULT_ERROR_MESSAGES } from "../config/errorConfig.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";

/**
 * Build OpenAI-compatible error response body
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {object} Error response object
 */
export function buildErrorBody(statusCode, message) {
  const errorInfo = ERROR_TYPES[statusCode] || 
    (statusCode >= 500 
      ? { type: "server_error", code: "internal_server_error" }
      : { type: "invalid_request_error", code: "" });

  return {
    error: {
      message: message || DEFAULT_ERROR_MESSAGES[statusCode] || "An error occurred",
      type: errorInfo.type,
      code: errorInfo.code
    }
  };
}

/**
 * Create error Response object (for non-streaming)
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {Response} HTTP Response object
 */
export function errorResponse(statusCode, message, extraHeaders = null) {
  return new Response(JSON.stringify(buildErrorBody(statusCode, message)), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders
    }
  });
}

/**
 * Write error to SSE stream (for streaming)
 * @param {WritableStreamDefaultWriter} writer - Stream writer
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 */
export async function writeStreamError(writer, statusCode, message) {
  const errorBody = buildErrorBody(statusCode, message);
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(`data: ${JSON.stringify(errorBody)}\n\n`));
}

/** Parse Retry-After (delta-seconds or HTTP-date) and GitHub reset headers. */
export function parseRateLimitHeaders(headers, nowMs = Date.now()) {
  const retryAfter = headers?.get?.("retry-after")?.trim?.() || "";
  let retryAfterMs = null;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      retryAfterMs = Math.max(0, seconds * 1000);
    } else {
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) retryAfterMs = Math.max(0, dateMs - nowMs);
    }
  }

  const resetSeconds = Number(headers?.get?.("x-ratelimit-reset") || "");
  const resetAtMs = Number.isFinite(resetSeconds) && resetSeconds > 0
    ? resetSeconds * 1000
    : null;
  const resetDelayMs = resetAtMs === null ? null : Math.max(0, resetAtMs - nowMs);
  const delays = [retryAfterMs, resetDelayMs].filter((value) => value !== null);
  const deadlines = [
    retryAfterMs === null ? null : nowMs + retryAfterMs,
    resetAtMs,
  ].filter((value) => value !== null);

  return {
    retryAfterMs: delays.length ? Math.max(...delays) : null,
    hasRetryAfter: retryAfterMs !== null,
    resetsAtMs: deadlines.length ? Math.max(...deadlines) : null,
  };
}

/**
 * Parse upstream provider error response
 * @param {Response} response - Fetch response from provider
 * @param {object} [executor] - Optional executor with parseError() override for provider-specific parsing
 * @returns {Promise<{statusCode: number, message: string, resetsAtMs?: number}>}
 */
export async function parseUpstreamError(response, executor = null) {
  let bodyText = "";
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "";
  }

  const parsedHeaders = parseRateLimitHeaders(response?.headers);
  const rateLimitMessage = /rate limit|secondary rate limit|abuse detection/i.test(bodyText);
  const rateLimited403 = response?.status === 403 && (
    response.headers?.get?.("x-ratelimit-remaining")?.trim?.() === "0" || rateLimitMessage
  );
  const hasRateLimitResponse = response?.status === 429
    || rateLimited403
    || (response?.status === 503 && parsedHeaders.hasRetryAfter);
  const headerRateLimit = {
    retryAfterMs: parsedHeaders.retryAfterMs,
    resetsAtMs: hasRateLimitResponse
      ? parsedHeaders.resetsAtMs
      : null,
  };

  // Let executor-specific parser extract provider-specific fields (e.g. codex resetsAtMs)
  if (executor && typeof executor.parseError === "function") {
    try {
      const parsed = executor.parseError(response, bodyText);
      if (parsed && typeof parsed === "object") {
        const msg = parsed.message || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;
        const parsedReset = parsed.resetsAtMs != null && Number.isFinite(Number(parsed.resetsAtMs))
          ? Number(parsed.resetsAtMs)
          : null;
        const deadlines = [headerRateLimit.resetsAtMs, parsedReset].filter((value) => value !== null);
        return {
          statusCode: parsed.status || response.status,
          message: msg,
          resetsAtMs: deadlines.length ? Math.max(...deadlines) : undefined,
        };
      }
    } catch { /* fall through to default parsing */ }
  }

  let message = "";
  try {
    const json = JSON.parse(bodyText);
    message = json.error?.message || json.message || json.error || bodyText;
  } catch {
    message = bodyText;
  }

  const messageStr = typeof message === "string" ? message : JSON.stringify(message);
  const finalMessage = messageStr || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;

  return {
    statusCode: response.status,
    message: finalMessage,
    resetsAtMs: headerRateLimit.resetsAtMs ?? undefined,
  };
}

/**
 * Create error result for chatCore handler
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {number} [resetsAtMs] - Optional precise cooldown expiry (ms epoch) for provider-specific quota errors
 * @returns {{ success: false, status: number, error: string, response: Response, resetsAtMs?: number }}
 */
export function createErrorResult(statusCode, message, resetsAtMs, extraHeaders = null) {
  const responseHeaders = new Headers(extraHeaders || {});
  if (Number.isFinite(Number(resetsAtMs)) && Number(resetsAtMs) > Date.now() && !responseHeaders.has("retry-after")) {
    responseHeaders.set("retry-after", String(Math.max(1, Math.ceil((Number(resetsAtMs) - Date.now()) / 1000))));
  }
  return {
    success: false,
    status: statusCode,
    error: message,
    resetsAtMs,
    response: errorResponse(statusCode, message, Object.fromEntries(responseHeaders.entries()))
  };
}

/** Convert a proactive credential-refresh failure into a terminal request result. */
export function createTokenRefreshBlockedResult(failure = {}) {
  const rateLimited = failure.rateLimited === true || failure.status === HTTP_STATUS.RATE_LIMITED;
  const statusCode = rateLimited || failure.status >= 500
    ? HTTP_STATUS.SERVICE_UNAVAILABLE
    : failure.status || HTTP_STATUS.BAD_GATEWAY;
  return createErrorResult(
    statusCode,
    failure.message || "Provider credential refresh did not complete",
    failure.resetsAtMs,
    {
      ...(failure.headers || {}),
      "x-transport-failure": rateLimited ? "token-refresh-rate-limited" : "token-refresh-blocked",
    },
  );
}

/**
 * Create unavailable response when all accounts are rate limited
 * @param {number} statusCode - Original error status code
 * @param {string} message - Error message (without retry info)
 * @param {string} retryAfter - ISO timestamp when earliest account becomes available
 * @param {string} retryAfterHuman - Human-readable retry info e.g. "reset after 30s"
 * @returns {Response}
 */
export function unavailableResponse(statusCode, message, retryAfter, retryAfterHuman, extraHeaders = null) {
  const retryAfterSec = Math.max(Math.ceil((new Date(retryAfter).getTime() - Date.now()) / 1000), 1);
  const msg = `${message} (${retryAfterHuman})`;
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    {
      status: statusCode,
      headers: {
        ...extraHeaders,
        "Content-Type": "application/json",
        // Intentionally mis-cased to prevent duplicate headers
        "retry-after": String(retryAfterSec)
      }
    }
  );
}

/**
 * Format provider error with context
 * @param {Error} error - Original error
 * @param {string} provider - Provider name
 * @param {string} model - Model name
 * @param {number|string} statusCode - HTTP status code or error code
 * @returns {string} Formatted error message
 */
export function formatProviderError(error, provider, model, statusCode) {
  const code = statusCode || error.code || "FETCH_FAILED";
  const message = error.message || "Unknown error";
  // Expose low-level cause (e.g. UND_ERR_SOCKET, ECONNRESET, ETIMEDOUT) for diagnosing fetch failures
  const causeCode = error.cause?.code;
  const causeMsg = error.cause?.message;
  const causeStr = causeCode || causeMsg ? ` (cause: ${[causeCode, causeMsg].filter(Boolean).join(": ")})` : "";
  return `[${code}]: ${message}${causeStr}`;
}

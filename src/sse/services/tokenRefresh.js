// Re-export from open-sse with local logger
import * as log from "../utils/logger.js";
import { getProviderConnectionById, updateProviderConnection } from "../../lib/localDb.js";
import {
  getProjectIdForConnection,
  invalidateProjectId,
  removeConnection,
} from "open-sse/services/projectId.js";
import {
  TOKEN_EXPIRY_BUFFER_MS as BUFFER_MS,
  refreshAccessToken as _refreshAccessToken,
  refreshClaudeOAuthToken as _refreshClaudeOAuthToken,
  refreshGoogleToken as _refreshGoogleToken,
  refreshCodexToken as _refreshCodexToken,
  refreshIflowToken as _refreshIflowToken,
  refreshGitHubToken as _refreshGitHubToken,
  refreshCopilotToken as _refreshCopilotToken,
  getAccessToken as _getAccessToken,
  refreshTokenByProvider as _refreshTokenByProvider,
  formatProviderCredentials as _formatProviderCredentials,
  getAllAccessTokens as _getAllAccessTokens,
  refreshKiroToken as _refreshKiroToken,
  refreshNousToken as _refreshNousToken,
  getRefreshLeadMs as _getRefreshLeadMs,
  refreshWithRetry as _refreshWithRetry,
} from "open-sse/services/tokenRefresh.js";
import {
  refreshProviderCredentials as _refreshProviderCredentials,
  shouldRefreshCredentials as _shouldRefreshCredentials,
  withCredentialRefreshLock,
} from "open-sse/services/oauthCredentialManager.js";
import { GithubExecutor } from "open-sse/executors/github.js";
import { resolveConnectionProxyConfig } from "../../lib/network/connectionProxy.js";
import { connectionProxyOptions } from "open-sse/utils/connectionProxyOptions.js";

export const TOKEN_EXPIRY_BUFFER_MS = BUFFER_MS;

// ─── Re-exports wrapped with local logger ─────────────────────────────────────

export const refreshAccessToken = (provider, refreshToken, credentials) =>
  _refreshAccessToken(provider, refreshToken, credentials, log);

export const refreshClaudeOAuthToken = (refreshToken) =>
  _refreshClaudeOAuthToken(refreshToken, log);

export const refreshGoogleToken = (refreshToken, clientId, clientSecret) =>
  _refreshGoogleToken(refreshToken, clientId, clientSecret, log);

export const refreshCodexToken = (refreshToken) =>
  _refreshCodexToken(refreshToken, log);

export const refreshIflowToken = (refreshToken) =>
  _refreshIflowToken(refreshToken, log);

export const refreshGitHubToken = (refreshToken) =>
  _refreshGitHubToken(refreshToken, log);

export const refreshCopilotToken = (githubAccessToken) =>
  _refreshCopilotToken(githubAccessToken, log);

export const refreshKiroToken = (refreshToken, providerSpecificData) =>
  _refreshKiroToken(refreshToken, providerSpecificData, log);

export const refreshNousToken = (refreshToken) =>
  _refreshNousToken(refreshToken, log);

export const getAccessToken = (provider, credentials) =>
  _getAccessToken(provider, credentials, log);

export const refreshTokenByProvider = (provider, credentials) =>
  _refreshTokenByProvider(provider, credentials, log);

export const formatProviderCredentials = (provider, credentials) =>
  _formatProviderCredentials(provider, credentials, log);

export const getAllAccessTokens = (userInfo) =>
  _getAllAccessTokens(userInfo, log);

export const shouldRefreshCredentials = (provider, credentials) =>
  _shouldRefreshCredentials(provider, credentials);

// ─── Lifecycle hook ───────────────────────────────────────────────────────────

/**
 * Call this when a connection is fully closed / removed.
 * Aborts any in-flight projectId fetch and evicts its cache entry,
 * preventing the module-level Maps from accumulating stale entries.
 *
 * @param {string} connectionId
 */
export function releaseConnection(connectionId) {
  if (!connectionId) return;
  removeConnection(connectionId);
  log.debug("TOKEN_REFRESH", "Released connection resources", { connectionId });
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Compute an ISO expiry timestamp from a relative expiresIn (seconds).
 * @param {number} expiresIn
 * @returns {string}
 */
function toExpiresAt(expiresIn) {
  return new Date(Date.now() + expiresIn * 1000).toISOString();
}

function normalizeExpiresAt(expiresAt) {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Providers that carry a real Google project ID.
 * @param {string} provider
 * @returns {boolean}
 */
function needsProjectId(provider) {
  return provider === "antigravity" || provider === "gemini-cli";
}

/**
 * Non-blocking: fetch the project ID for a connection after a token refresh and
 * persist it to localDb.  Invalidates the stale cached value first so the fetch
 * always retrieves a fresh one.
 *
 * @param {string} provider
 * @param {string} connectionId
 * @param {string} accessToken
 */
function _refreshProjectId(provider, connectionId, accessToken) {
  if (!needsProjectId(provider) || !connectionId || !accessToken) return;

  // Invalidate the stale cached entry so getProjectIdForConnection does a real fetch
  invalidateProjectId(connectionId);

  // Lazy resolution: Do not eagerly trigger onboardUser during background token refresh.
  // Eagerly fetching projectId across multiple accounts simultaneously triggers Google Cloud anti-abuse / rate limits.
  // Runtime handlers (e.g. chat handler) will lazily call getProjectIdForConnection() on demand.
  if (process.env.EAGER_PROJECT_ID_REFRESH === "true") {
    getProjectIdForConnection(connectionId, accessToken, provider)
      .then((projectId) => {
        if (!projectId) return;
        updateProviderCredentials(connectionId, { projectId }).catch((err) => {
          log.debug("TOKEN_REFRESH", "Failed to persist refreshed projectId", {
            connectionId,
            error: err?.message ?? err,
          });
        });
      })
      .catch((err) => {
        log.debug("TOKEN_REFRESH", "Failed to fetch projectId after token refresh", {
          connectionId,
          error: err?.message ?? err,
        });
      });
  }
}

// ─── Local-specific: persist credentials to localDb ──────────────────────────

/**
 * Persist updated credentials for a connection to localDb.
 * Only fields that are present in `newCredentials` are written.
 *
 * @param {string} connectionId
 * @param {object} newCredentials
 * @returns {Promise<boolean>}
 */
export async function updateProviderCredentials(connectionId, newCredentials) {
  try {
    const updates = {};

    if (newCredentials.accessToken)         updates.accessToken  = newCredentials.accessToken;
    if (newCredentials.refreshToken)        updates.refreshToken = newCredentials.refreshToken;
    if (newCredentials.apiKey)              updates.apiKey       = newCredentials.apiKey;
    if (newCredentials.idToken)             updates.idToken = newCredentials.idToken;
    if (newCredentials.lastRefreshAt)       updates.lastRefreshAt = newCredentials.lastRefreshAt;
    if (newCredentials.expiresAt)           updates.expiresAt = newCredentials.expiresAt;
    if (newCredentials.expiresIn) {
      updates.expiresAt = toExpiresAt(newCredentials.expiresIn);
      updates.expiresIn = newCredentials.expiresIn;
    } else if (newCredentials.expiresAt) {
      const expiresAt = normalizeExpiresAt(newCredentials.expiresAt);
      if (expiresAt) {
        updates.expiresAt = expiresAt;
        updates.expiresIn = Math.max(1, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      }
    }
    if (newCredentials.providerSpecificData) {
      updates.providerSpecificData = {
        ...(newCredentials.existingProviderSpecificData || {}),
        ...newCredentials.providerSpecificData,
      };
    }
    if (newCredentials.copilotToken || newCredentials.copilotTokenExpiresAt) {
      updates.providerSpecificData = {
        ...(updates.providerSpecificData || newCredentials.existingProviderSpecificData || {}),
        ...(newCredentials.copilotToken ? { copilotToken: newCredentials.copilotToken } : {}),
        ...(newCredentials.copilotTokenExpiresAt ? { copilotTokenExpiresAt: newCredentials.copilotTokenExpiresAt } : {}),
      };
    }
    if (newCredentials.projectId)            updates.projectId = newCredentials.projectId;

    const result = await updateProviderConnection(connectionId, updates);
    log.info("TOKEN_REFRESH", "Credentials updated in localDb", {
      connectionId,
      success: !!result
    });
    return !!result;
  } catch (error) {
    log.error("TOKEN_REFRESH", "Error updating credentials in localDb", {
      connectionId,
      error: error.message,
    });
    return false;
  }
}

/** Retry short-lived local DB failures after a rotating OAuth refresh. */
export async function updateProviderCredentialsWithRetry(connectionId, newCredentials, attempts = 3) {
  const maxAttempts = Math.max(1, Math.min(5, Number(attempts) || 3));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (await updateProviderCredentials(connectionId, newCredentials)) return true;
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
  return false;
}

/** Persist a GitHub token rotation before any request is retried with it. */
export async function persistGitHubCredentials(connectionId, newCredentials, existingProviderSpecificData = {}) {
  const persistable = {
    ...newCredentials,
    existingProviderSpecificData,
    ...(newCredentials.accessToken || newCredentials.refreshToken
      ? { lastRefreshAt: newCredentials.lastRefreshAt || new Date().toISOString() }
      : {}),
  };
  return updateProviderCredentialsWithRetry(connectionId, persistable);
}

// ─── Local-specific: proactive token refresh ─────────────────────────────────

/**
 * Shared, per-connection GitHub OAuth + Copilot refresh transaction.
 * The lock covers latest-credential read, upstream exchanges, persistence, and
 * normalized result delivery so proactive and request-time callers share one contract.
 */
export async function refreshGitHubCredentialsLocked(credentials, logger = log, { force = false } = {}) {
  const outcome = await withCredentialRefreshLock("github", credentials, async () => {
    let current = {
      ...credentials,
      providerSpecificData: credentials.providerSpecificData ? { ...credentials.providerSpecificData } : {},
    };
    const connectionId = current.connectionId || current.id;
    if (!connectionId) {
      return {
        credentials: current,
        attempted: false,
        refreshed: false,
        blocked: true,
        persisted: false,
        failure: { status: 503, rateLimited: false, headers: {}, resetsAtMs: null, message: "GitHub credentials have no connection ID; rotated tokens cannot be persisted" },
      };
    }
    current.connectionId = connectionId;

    // Re-read after acquiring the lock. A caller can hold a stale request snapshot
    // even if another request completed a rotating refresh just before it entered.
    const latest = await getProviderConnectionById(connectionId).catch(() => null);
    let snapshotSuperseded = false;
    if (latest) {
      const latestRefreshMs = Date.parse(latest.lastRefreshAt || "");
      const currentRefreshMs = Date.parse(current.lastRefreshAt || "");
      const latestHasDifferentRefreshToken = Boolean(latest.refreshToken && latest.refreshToken !== current.refreshToken);
      const latestHasNewerTimestamp = Number.isFinite(latestRefreshMs)
        && (!Number.isFinite(currentRefreshMs) || latestRefreshMs > currentRefreshMs);
      snapshotSuperseded = latestHasDifferentRefreshToken || latestHasNewerTimestamp;
      if (snapshotSuperseded) {
        current = {
          ...current,
          accessToken: latest.accessToken || current.accessToken,
          refreshToken: latest.refreshToken || current.refreshToken,
          expiresAt: latest.expiresAt || latest.tokenExpiresAt || current.expiresAt,
          lastRefreshAt: latest.lastRefreshAt || current.lastRefreshAt,
          providerSpecificData: { ...current.providerSpecificData, ...(latest.providerSpecificData || {}) },
        };
      }
    }

    // A 401 from a stale snapshot should retry with the already-rotated DB tokens,
    // not consume the previous refresh token a second time.
    if (force && snapshotSuperseded) {
      return { credentials: current, attempted: false, refreshed: true, blocked: false, persisted: true, reusedLatest: true, failure: null };
    }

    const copilotToken = current.providerSpecificData?.copilotToken;
    const rawCopilotExpiresAt = current.providerSpecificData?.copilotTokenExpiresAt;
    const numericCopilotExpiry = Number(rawCopilotExpiresAt);
    const copilotExpiresAt = rawCopilotExpiresAt == null
      ? 0
      : Number.isFinite(numericCopilotExpiry)
        ? numericCopilotExpiry < 1e12 ? numericCopilotExpiry * 1000 : numericCopilotExpiry
        : Date.parse(rawCopilotExpiresAt) || 0;
    const remaining = copilotExpiresAt - Date.now();
    const oauthNeedsRefresh = force || _shouldRefreshCredentials("github", current);
    const copilotNeedsRefresh = !copilotToken || remaining < TOKEN_EXPIRY_BUFFER_MS;

    if (!oauthNeedsRefresh && !copilotNeedsRefresh) {
      return { credentials: current, attempted: false, refreshed: false, blocked: false, persisted: true, failure: null };
    }

    logger.info("TOKEN_REFRESH", "Refreshing GitHub OAuth/Copilot credentials", {
      provider: "github",
      force,
      oauthNeedsRefresh,
      copilotExpiresIn: copilotToken ? Math.round(remaining / 1000) : "missing",
    });

    const resolvedProxy = await resolveConnectionProxyConfig(current.providerSpecificData || {});
    const hasConfiguredPool = Boolean(current.providerSpecificData?.proxyPoolId && current.providerSpecificData.proxyPoolId !== "__none__");
    const hasConfiguredLegacyProxy = current.providerSpecificData?.connectionProxyEnabled === true
      && Boolean(current.providerSpecificData?.connectionProxyUrl);
    if (resolvedProxy.source === "error" && (hasConfiguredPool || hasConfiguredLegacyProxy)) {
      return {
        credentials: current,
        attempted: true,
        refreshed: false,
        blocked: true,
        persisted: true,
        failure: { status: 503, rateLimited: false, headers: {}, resetsAtMs: null, message: "Unable to resolve the configured GitHub credential-refresh proxy" },
      };
    }

    const executor = new GithubExecutor();
    const refreshed = await _refreshWithRetry(
      () => executor.refreshCredentials(current, logger, connectionProxyOptions(resolvedProxy)),
      3,
      logger,
    );

    if (refreshed?.kind === "token_refresh_blocked") {
      const partial = refreshed.credentials || {};
      const rotated = (partial.accessToken && partial.accessToken !== current.accessToken)
        || (partial.refreshToken && partial.refreshToken !== current.refreshToken);
      const lastRefreshAt = rotated ? new Date().toISOString() : undefined;
      const persisted = await updateProviderCredentialsWithRetry(connectionId, {
        ...partial,
        ...(lastRefreshAt ? { lastRefreshAt } : {}),
        existingProviderSpecificData: current.providerSpecificData,
      });
      const merged = {
        ...current,
        ...partial,
        ...(lastRefreshAt ? { lastRefreshAt } : {}),
        providerSpecificData: partial.providerSpecificData
          ? { ...current.providerSpecificData, ...partial.providerSpecificData }
          : current.providerSpecificData,
      };
      if (partial.accessToken && partial.accessToken !== current.accessToken) {
        _refreshProjectId("github", connectionId, partial.accessToken);
      }
      const failure = persisted
        ? refreshed.failure
        : {
            ...refreshed.failure,
            status: 503,
            rateLimited: false,
            message: "GitHub OAuth/Copilot credentials rotated but could not be persisted after retries",
          };
      return { credentials: merged, attempted: true, refreshed: false, blocked: true, persisted, failure };
    }

    if (refreshed?.accessToken || refreshed?.copilotToken) {
      const lastRefreshAt = new Date().toISOString();
      const persisted = await updateProviderCredentialsWithRetry(connectionId, {
        ...refreshed,
        lastRefreshAt,
        existingProviderSpecificData: current.providerSpecificData,
      });
      const merged = {
        ...current,
        ...refreshed,
        lastRefreshAt,
        expiresAt: refreshed.expiresIn ? toExpiresAt(refreshed.expiresIn) : current.expiresAt,
        providerSpecificData: {
          ...current.providerSpecificData,
          copilotToken: refreshed.copilotToken ?? current.providerSpecificData?.copilotToken ?? null,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt ?? current.providerSpecificData?.copilotTokenExpiresAt ?? null,
        },
      };
      if (!persisted) {
        return {
          credentials: merged,
          attempted: true,
          refreshed: false,
          blocked: true,
          persisted: false,
          failure: { status: 503, rateLimited: false, headers: {}, resetsAtMs: null, message: "Refreshed GitHub credentials could not be persisted after retries" },
        };
      }
      _refreshProjectId("github", connectionId, merged.accessToken);
      return { credentials: merged, attempted: true, refreshed: true, blocked: false, persisted: true, failure: null };
    }

    return {
      credentials: current,
      attempted: true,
      refreshed: false,
      blocked: true,
      persisted: true,
      failure: { status: 503, rateLimited: false, headers: {}, resetsAtMs: null, message: "GitHub OAuth/Copilot credential refresh did not complete" },
    };
  });

  return {
    ...outcome,
    credentials: outcome.credentials ? {
      ...outcome.credentials,
      providerSpecificData: outcome.credentials.providerSpecificData
        ? { ...outcome.credentials.providerSpecificData }
        : outcome.credentials.providerSpecificData,
    } : outcome.credentials,
    failure: outcome.failure ? { ...outcome.failure, headers: { ...(outcome.failure.headers || {}) } } : null,
  };
}

/**
 * Check whether the provider token (and, for GitHub, the Copilot token) is
 * about to expire and refresh it proactively.
 *
 * @param {string} provider
 * @param {object} credentials
 * @param {{ force?: boolean }} [options]  force=true skips the on-request lead check
 *   (used by background scheduler which applies a larger lead). Request path omits this.
 * @returns {Promise<object>} updated credentials object
 */
export async function checkAndRefreshToken(provider, credentials, options = {}) {
  let creds = { ...credentials };
  if (!creds.connectionId && creds.id) {
    creds.connectionId = creds.id;
  }

  const force = options?.force === true;
  if (provider === "github") {
    const outcome = await refreshGitHubCredentialsLocked(creds, log, { force });
    const updated = { ...outcome.credentials };
    if (outcome.blocked) updated._tokenRefreshBlocked = outcome.failure;
    return updated;
  }

  // Adopt latest DB tokens: OpenAI rotates the refresh token on every refresh, and
  // refreshing with a stale snapshot (reuse) revokes the whole session → account logout.
  if (creds.connectionId) {
    const latest = await getProviderConnectionById(creds.connectionId).catch(() => null);
    const latestRefreshMs = Date.parse(latest?.lastRefreshAt || "");
    const credsRefreshMs = Date.parse(creds.lastRefreshAt || "");
    const dbIsNewer = Number.isFinite(latestRefreshMs)
      && (!Number.isFinite(credsRefreshMs) || latestRefreshMs > credsRefreshMs);
    if (dbIsNewer && latest.refreshToken && latest.refreshToken !== creds.refreshToken) {
      creds = {
        ...creds,
        refreshToken: latest.refreshToken,
        accessToken: latest.accessToken || creds.accessToken,
        expiresAt: latest.expiresAt || latest.tokenExpiresAt || creds.expiresAt,
        lastRefreshAt: latest.lastRefreshAt || creds.lastRefreshAt,
      };
    }
  }

  // ── 1. Regular access-token expiry ────────────────────────────────────────
  if (provider !== "github" && (force || _shouldRefreshCredentials(provider, creds))) {
    const expiresAt = creds.expiresAt ? new Date(creds.expiresAt).getTime() : null;
    const remaining = expiresAt ? expiresAt - Date.now() : null;
    const refreshLead = _getRefreshLeadMs(provider);

    log.info("TOKEN_REFRESH", "Refreshing provider credentials proactively", {
      provider,
      expiresIn: remaining === null ? null : Math.round(remaining / 1000),
      refreshLeadMs: refreshLead,
      lastRefreshAt: creds.lastRefreshAt || null,
    });

    const newCreds = await _refreshProviderCredentials(provider, creds, log);
    if (newCreds?.accessToken || newCreds?.apiKey || newCreds?.copilotToken) {
      const mergedCreds = {
        ...newCreds,
        existingProviderSpecificData: creds.providerSpecificData,
      };

      // Persist to DB (non-blocking path continues below)
      await updateProviderCredentials(creds.connectionId, mergedCreds);

      creds = {
        ...creds,
        ...newCreds,
        expiresAt: newCreds.expiresIn
          ? toExpiresAt(newCreds.expiresIn)
          : normalizeExpiresAt(newCreds.expiresAt) || newCreds.expiresAt || creds.expiresAt,
        providerSpecificData: newCreds.providerSpecificData
          ? { ...creds.providerSpecificData, ...newCreds.providerSpecificData }
          : creds.providerSpecificData,
      };

      // Non-blocking: refresh projectId with the new access token
      _refreshProjectId(provider, creds.connectionId, creds.accessToken);
    }
  }



  return creds;
}

// ─── Local-specific: combined GitHub + Copilot refresh ───────────────────────

/**
 * Refresh the GitHub OAuth token and immediately exchange it for a fresh
 * Copilot token.
 *
 * @param {object} credentials  – must contain `refreshToken`
 * @returns {Promise<object|null>} merged credentials or the raw GitHub credentials on Copilot failure
 */
export async function refreshGitHubAndCopilotTokens(credentials) {
  const newGitHubCreds = await refreshGitHubToken(credentials.refreshToken);
  if (!newGitHubCreds?.accessToken) return newGitHubCreds;

  const copilotToken = await refreshCopilotToken(newGitHubCreds.accessToken);
  if (!copilotToken) return newGitHubCreds;

  return {
    ...newGitHubCreds,
    providerSpecificData: {
      copilotToken:          copilotToken.token,
      copilotTokenExpiresAt: copilotToken.expiresAt,
    },
  };
}

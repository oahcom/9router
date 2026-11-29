import crypto from "crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { MEMORY_CONFIG, OPENCODE_TRANSPORT_CONFIG } from "../config/runtimeConfig.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { injectReasoningContent } from "../utils/reasoningContentInjector.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { isMuseSparkModel } from "../providers/models/helpers.js";
import { applyFingerprintTools } from "../utils/opencodeFingerprint.js";
import { applyOpencodeTransportHeaders } from "./opencodeTransportHeaders.js";
import { bumpTransportGeneration, fetchViaTransport } from "../utils/opencodeTransport.js";
import { opencodeTlsFetch } from "../services/opencodeTlsClient.js";
import { normalizeString, resolveEffectiveProxyUrl } from "../utils/proxyResolution.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import {
  asipRotationEnabled,
  rotateEgress,
  asipEgressForPort,
  markAsipProxyCooling,
} from "../utils/asipRotate.js";
import { classifyRotateReason } from "../utils/egressClassify.js";
import { generationFor } from "../utils/egressGeneration.js";

function tagWarnWithRequest(log, reqId) {
  if (!log || typeof log.warn !== "function" || !reqId) return log;
  // 给这个请求的每条 warn 追加 (req=xxx)，429/换线时能按 reqId 串起一次请求的全过程。
  //
  // 两个坑，都是踩过的：
  // 1) 不能 {...log}：class logger / 模块导出的 debug·info·errorLine 在原型上，
  //    浅拷贝只复制自有属性，日志会静默消失。
  // 2) 也不能 Object.create(log) 之后直接赋值：log 常常是 webpack 的模块导出对象，
  //    warn 是只有 getter 的访问器，往继承来的访问器上赋值在严格模式下抛
  //    TypeError: Cannot set property warn of #<Object> which has only a getter ——
  //    每个请求直接 502。必须用 defineProperty 建自有数据属性盖住它。
  // 兜底：诊断逻辑再出任何岔子也只是没有后缀，绝不能把请求打死。
  try {
    const warn = log.warn.bind(log);
    const wrapped = Object.create(log);
    Object.defineProperty(wrapped, "warn", {
      value: (tag, message, data) => warn(tag, message + " (req=" + reqId + ")", data),
      writable: true,
      configurable: true,
      enumerable: false,
    });
    // sidecar 在响应头之后断流时也要能按 reqId 对回本次请求；通过日志
    // 上下文传递，保持 fetchViaTransport 的四参数签名与既有调用契约不变。
    Object.defineProperty(wrapped, "opencodeRequestId", {
      value: reqId,
      configurable: true,
      enumerable: false,
    });
    return wrapped;
  } catch {
    return log;
  }
}

// 传输层诊断：有请求上下文就回 tag 体系，没有就退回 console —— 不能因为没 log 而静默。
function warnTransport(log, message) {
  if (log && typeof log.warn === "function") log.warn("TRANSPORT", message);
  else console.warn("[OpenCode] " + message);
}

const DECLINE_LOG_INTERVAL_MS = 60_000;
const declineLogState = new Map();

// 换线被拒的原因按 reason 聚合：429 风暴时每个请求都会撞上同一句，
// 逐条打会淹掉真正的信号，完全不打又等于没有归因（审查发现）。
function logDecline(log, reason, now = Date.now()) {
  const key = String(reason || "unknown");
  const state = declineLogState.get(key) || { at: 0, suppressed: 0 };
  if (now - state.at < DECLINE_LOG_INTERVAL_MS) {
    state.suppressed += 1;
    declineLogState.set(key, state);
    return;
  }
  const suffix = state.suppressed ? " (+" + state.suppressed + " suppressed)" : "";
  declineLogState.set(key, { at: now, suppressed: 0 });
  const line = "asip declined (" + key + "); no retry" + suffix;
  if (log?.warn) log.warn("EGRESS", line);
  else console.warn("[OpenCode] EGRESS " + line);
}

import {
  resolveEgress,
  markEgressCooling,
  getEgressCooldown,
  hasActiveDirectCooldown,
  parseRetryAfterMs,
  syntheticRateLimitResponse,
  describeEgress,
  DIRECT_EGRESS_ID,
  resetEgressState,
} from "../utils/egress.js";

const MAX_LOCAL_COOLDOWN_MS = 60_000;

// 一条请求最多打几发（含首发）。单发打不中不是换线失效：换上去的地址本身常在
// 几秒内也被封（2026-11-10 23:31 req=waukibt63：新地址服役 139s 即 429，第二发
// 仍 429）。失败率按单发拦截率做乘法下降；三发（首发 + 两次换线）是效果与耗时的折中。
// 封顶次数默认 6 = 六个常规闸口（7890/7892-7896）全覆盖：3 是旧默认，
// 只够试 2 条备线，仍有健康闸口时请求就被打死（wfzj8cftg 型漏出，与
// 「有闸口可用时 0 生产 429」目标冲突）。防死循环不靠这个数 —— 同址白打由
// triedEgress/triedPoolNodes 拒绝，总时长由 ROTATE_ATTEMPT_BUDGET_MS 兜底。
export const MAX_ROTATE_ATTEMPTS = Math.max(1, Number(process.env.OPENCODE_ROTATE_ATTEMPTS || 6));
// 换线重试的时间窗口。超预算就不再打：宁可把 429 交回调用方，
// 也不要把一条请求拖到几十秒——上游限流窗口本来就不是秒级。
// 起算点 = rotateStartedAt（进入换线阶段的时刻，见 executeInner 内的初始化）：
// 首发上游等待与 re-session replay 不消耗它（2026-11-25 修复，旧实现用
// requestStartedAt 起算会把首发等待算进 25s，导致首轮即 budget spent、
// 有 OK 节点也不换线）。2026-11-25 审查裁定 B 的语义约束仍然有效：
// 窗口总长 25s 不放宽（客户端约 42s 就超时，放宽只会让慢请求更久占住连接），
// 避免后续分析把 budget spent 误读成「打满了 6 次」。
export const ROTATE_ATTEMPT_BUDGET_MS = Number(process.env.OPENCODE_ROTATE_BUDGET_MS || 25000);
// asip 的 switched_at 是「秒」，转成毫秒后精度只有 1s；拿它跟本进程的 ms 级
// requestStartedAt 比大小，差 1ms 就会把「刚换过线」判成「没换」。判定窗口统一
// 放宽 1s：这一秒内的换线仍然算数（线确实是新的），更早的照旧不算。
const ROTATE_CLOCK_SLACK_MS = 1000;

import { ANTHROPIC_API_VERSION } from "../providers/shared.js";
import { clearProxyDispatchers } from "../utils/proxyFetch.js";
import {
  normalizeResponsesInput,
  clampResponsesCallId,
  coerceResponsesArguments,
  coerceResponsesOutput,
} from "../translator/formats/responsesApi.js";

// OpenCode v2 UA shape: opencode/<channel>/<version>/<client>. Upstream rejects
// the v1 "opencode/1.18.x" form with 403 FreeTierError since 2026-10-14.
const OPENCODE_UA = "opencode/latest/2.0.26/cli";
const OPENCODE_CLIENT = "cli";
const MAX_SESSION_LENGTH = 256;
const MAX_TOOL_NAME_LEN = 128;
const SESSION_HEADER = "x-opencode-session";
const SESSION_FIELD = "_opencodeSession";

// 每个出口 IP 固定 15 个上游会话；IP 变即重建，IP 内每 10 次轮换一个。
// 旧方案「每天固定 15 个、全天所有出口复用」实测会被上游按 session 全局烧穿：
// 同一 IP 换 session 立即 OK，而旧 15 个整串 429（见 asip docs §五）。
const SESSION_POOL_SIZE = 15;
const SESSION_POOL_SWITCH_EVERY = 10;
const SESSION_POOL_MAX_KEYS = 8192;
const sessionPools = new Map();
const poolKeyBySessionId = new Map();

function sessionPoolKey(egressIp, egressId) {
  const ip = String(egressIp || "").trim();
  if (ip) return `ip:${ip}`;
  const id = String(egressId || "").trim();
  return id ? `eg:${id}` : "eg:default";
}

function mintSessionPool() {
  const list = [];
  for (let i = 0; i < SESSION_POOL_SIZE; i++) list.push(generateSessionId());
  for (let i = list.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function evictSessionPool() {
  if (sessionPools.size < SESSION_POOL_MAX_KEYS) return;
  const oldestKey = sessionPools.keys().next().value;
  const oldest = sessionPools.get(oldestKey);
  sessionPools.delete(oldestKey);
  if (oldest) for (const id of oldest.list) poolKeyBySessionId.delete(id);
}

function nextSessionInPool(key, { rotate = false } = {}) {
  let pool = sessionPools.get(key);
  if (!pool) {
    evictSessionPool();
    pool = { list: mintSessionPool(), idx: 0, used: 0, lastUsed: Date.now() };
    sessionPools.set(key, pool);
    for (const id of pool.list) poolKeyBySessionId.set(id, key);
  }
  pool.lastUsed = Date.now();
  // LRU：把刚用过的池移到 Map 末尾，evictSessionPool 淘汰的才是真正的冷池。
  sessionPools.delete(key);
  sessionPools.set(key, pool);
  if (rotate || pool.used >= SESSION_POOL_SWITCH_EVERY) {
    pool.idx = (pool.idx + 1) % pool.list.length;
    pool.used = 0;
  }
  const id = pool.list[pool.idx];
  pool.used += 1;
  if (process.env.OPENCODE_SESSION_TRACE === "1") {
    console.warn(`[SESSION] key=${key} idx=${pool.idx} used=${pool.used} sid=${id}`);
  }
  return id;
}

function pickSessionForEgress(egressIp = "", egressId = "", opts = {}) {
  return nextSessionInPool(sessionPoolKey(egressIp, egressId), opts);
}

function nextSessionInPreparedPool(prepared) {
  const current = prepared?.[SESSION_FIELD];
  const key = poolKeyBySessionId.get(current) || sessionPoolKey("", "");
  return nextSessionInPool(key, { rotate: true });
}
export const OPENCODE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const BASE62_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// chatCore falls back to `crypto.randomUUID() + Date.now()` for providerSessionId
// when the downstream request carries no session hint. Treating that synthetic
// seed as a real conversation hint gives every request its own upstream session.
const SYNTHETIC_SESSION_SEED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\d{13}$/i;

function hasValidOpencodeVersion(ua) {
  const m = String(ua || "").match(/^opencode\/[a-z0-9-]+\/(\d+)\.\d+\.\d+\/[a-z0-9-]+$/i);
  return !!m && parseInt(m[1], 10) >= 2;
}
// Models served by /inference/v1/responses; every other model stays on /chat/completions.
const RESPONSES_MODELS = new Set([
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
]);
const MESSAGES_MODELS = new Set(["union-alpha"]);

let lastTimestamp = 0;
let counter = 0;

function unstableRandom() {
  const bytes = crypto.randomBytes(14);
  let randomPart = "";
  for (let i = 0; i < 14; i++) {
    randomPart += BASE62_CHARS[bytes[i] % 62];
  }
  return randomPart;
}

// Session prefix = 12 hex of ~(timeMs * 0x1000 + counter), low 48 bits, like the CLI.
// Upstream decodes it and rejects a non-small counter with 403 FreeTierError
// (live probes: counter 0–16 pass, >=100 fail), so the counter must stay real.
const SESSION_PREFIX_MASK = (1n << 48n) - 1n;
const SESSION_COUNTER_MAX = 16;

function descendingTimeHex(time, counterValue) {
  return (~(BigInt(time) * 0x1000n + BigInt(counterValue)) & SESSION_PREFIX_MASK)
    .toString(16)
    .padStart(12, "0");
}

export function generateSessionId(timestamp = Date.now()) {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter = (counter % SESSION_COUNTER_MAX) + 1;
  return `ses_${descendingTimeHex(timestamp, counter)}${unstableRandom()}`;
}

// Upstream decodes the session prefix as a timestamp and rejects ids whose clock
// is far from the request with a 429 FreeUsageLimitError. Mint translated ids from
// the current clock, then cache per hint + rotation epoch so a conversation keeps
// one session across turns instead of getting a fresh one every request.
const translatedOpencodeSessions = new Map();
const MAX_TRANSLATED_SESSIONS = 1000;

function syntheticTransportError(message, failure = null) {
  const headers = {
    "content-type": "application/json",
    "retry-after": "1",
    "x-transport-error-type": "synthetic",
  };
  // 具体是哪一种传输失败随响应带走，而不是写进某个模块级变量：
  // 那种「最后一次失败」在并发下是别人的。
  // 只放行纯 ASCII 短标签：Head 值里混进中文或换行会让 Response 构造直接抛，
  // 一次 503 就变成 502。
  if (failure && /^[a-z0-9:_.-]{1,64}$/i.test(failure)) headers["x-transport-failure"] = failure;
  return new Response(JSON.stringify({
    type: "error",
    error: { type: "UpstreamTransportError", message },
  }), { status: 503, headers });
}


// 都发生在上游首字节之前，可以安全重放：sidecar 的 19s 定时器先到是
// upstream-timeout，父进程 20s 定时器先到是 header-timeout；连接失败则记为
// upstream-fetch-failed。三者都可能是死 socket，也可能是出口悬挂。
const TRANSPORT_REPLAY_FAILURES = new Set([
  "header-timeout", "upstream-timeout", "upstream-fetch-failed",
]);

/**
 * 换线后的清池，只失效本次涉及的端口：失败端口 + 换线目标端口。
 *
 * 承担的语义与旧的无参调用完全一致：「换出口后池化连接仍拴在旧隧道上，重试/
 * 下一条必须走新连接」——undici 会复用 TCP，Bun sidecar 按 proxy|generation
 * 复用 FetchSession，不清就等于拿新选择器走旧连接、429 照旧。
 * 收窄的只是爆炸半径：换线只动一条线，另外 5 个端口的暖连接是无辜的，全局
 * bump 会让它们陪葬（egressGeneration 模块注释点名的老毛病）。无关端口若真
 * 陈旧（daemon 批量换线没通知本进程），socket 失败路径的
 * invalidatePortConnections 会按端口兜底。URL 判不出来时回退全局——与旧行为
 * 一致，宁可多清不可漏清。
 */
export function invalidateEgressConnections(oldUrl, newUrl) {  // 导出仅测试用（P0-2 契约）
  // 精准失效（P0-2，2026-11-15）：只动本次涉及的出口。旧实现 oldUrl 为空时
  // 用 `|| undefined` 落到 clearProxyDispatchers() 的整池 clear() 与
  // bumpTransportGeneration(null) 的 globalGen 全端口 bump —— 一次换线把
  // 同进程其它在途请求的暖连接/ sidecar 会话全部陪葬。出口未知（直连/未指派）
  // 时宁可不动池：坏连接会自己再失败并走逐端口失效，陪葬是不可逆的。
  if (oldUrl) {
    clearProxyDispatchers(oldUrl);
    bumpTransportGeneration(oldUrl);
  }
  if (newUrl && newUrl !== oldUrl) {
    clearProxyDispatchers(newUrl);
    bumpTransportGeneration(newUrl);
  }
}

// 上游 ce060c79 的 TLS 兜底默认关着：那条路从本机 IP 直出（绕开池子和 ASIP），
// wreq-js 缺失时还会在请求里跑一次 npm install —— 两件事都不该在没人要求时发生。
// 开关在 runtimeConfig 里统一读：OPENCODE_TLS_FALLBACK=on 才开。
const TLS_FALLBACK_ENABLED = OPENCODE_TRANSPORT_CONFIG.tlsFallback;


export function translateSessionId(sessionId, clientTool = "", egressId = "", epoch = 0) {
  if (typeof sessionId === "string" && OPENCODE_SESSION_RE.test(sessionId.trim())) {
    return sessionId.trim();
  }
  const key = `${clientTool || "generic"}\0${egressId || "-"}\0${epoch}\0${sessionId || ""}`;
  const existing = translatedOpencodeSessions.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    translatedOpencodeSessions.delete(key);
    translatedOpencodeSessions.set(key, existing);
    return existing.sessionId;
  }
  const translated = generateSessionId();
  if (translatedOpencodeSessions.size >= MAX_TRANSLATED_SESSIONS) {
    translatedOpencodeSessions.delete(translatedOpencodeSessions.keys().next().value);
  }
  translatedOpencodeSessions.set(key, { sessionId: translated, lastUsed: Date.now() });
  return translated;
}

function normalizeSession(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > MAX_SESSION_LENGTH) return null;
  return normalized;
}

function nativeSession(headers) {
  if (!headers || typeof headers !== "object") return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === SESSION_HEADER) {
      const normalized = normalizeSession(value);
      if (normalized && OPENCODE_SESSION_RE.test(normalized)) return normalized;
    }
  }
  return null;
}

// One stable x-opencode-session per downstream identity, evicted after
// MEMORY_CONFIG.sessionTtlMs like the other session stores. Production 429
// bodies carry no timing, so a fresh session per request was assumed to be
// the cost driver; that assumption is unverified — see the 08:00 wall-clock
// window measured in asip's ledger (`.warp_ip_used.json`).
const stableOpencodeSessions = new Map();
const opencodeSessionEpochs = new Map();
const MAX_STABLE_SESSIONS = 1000;
const stableSessionCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of stableOpencodeSessions) {
    if (now - entry.lastUsed > MEMORY_CONFIG.sessionTtlMs) {
      stableOpencodeSessions.delete(key);
    }
  }
  for (const [key, entry] of opencodeSessionEpochs) {
    if (now - entry.lastUsed > MEMORY_CONFIG.sessionTtlMs) {
      opencodeSessionEpochs.delete(key);
    }
  }
  for (const [key, entry] of translatedOpencodeSessions) {
    if (now - entry.lastUsed > MEMORY_CONFIG.sessionTtlMs) {
      translatedOpencodeSessions.delete(key);
    }
  }
}, MEMORY_CONFIG.sessionCleanupIntervalMs);
if (stableSessionCleanup.unref) stableSessionCleanup.unref();

function identityKey(credentials) {
  const connectionId = credentials?.connectionId || credentials?.id;
  if (connectionId) return `opencode:conn:${String(connectionId).slice(0, 128)}`;
  const raw = credentials?.rawHeaders || {};
  const auth = raw.authorization || raw.Authorization || raw["x-api-key"] || raw["X-Api-Key"] || "";
  if (auth) {
    const digest = crypto.createHash("sha256").update(String(auth)).digest("hex").slice(0, 32);
    return `opencode:auth:${digest}`;
  }
  return "opencode:default";
}

function sessionScopeKey(credentials, egressId) {
  return `${identityKey(credentials)}\0${egressId || DIRECT_EGRESS_ID}`;
}

function sessionEpoch(credentials, egressId) {
  return opencodeSessionEpochs.get(sessionScopeKey(credentials, egressId))?.epoch || 0;
}

function rotateSession(credentials, egressId) {
  if (nativeSession(credentials?.rawHeaders)) return false;
  const key = sessionScopeKey(credentials, egressId);
  const current = opencodeSessionEpochs.get(key);
  if (opencodeSessionEpochs.size >= MAX_STABLE_SESSIONS && !current) {
    opencodeSessionEpochs.delete(opencodeSessionEpochs.keys().next().value);
  }
  opencodeSessionEpochs.set(key, { epoch: (current?.epoch || 0) + 1, lastUsed: Date.now() });
  stableOpencodeSessions.delete(key);
  return true;
}

export function stableSessionId(credentials, egressId = "") {
  const key = sessionScopeKey(credentials, egressId);
  const existing = stableOpencodeSessions.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    stableOpencodeSessions.delete(key);
    stableOpencodeSessions.set(key, existing);
    return existing.sessionId;
  }
  const sessionId = generateSessionId();
  if (stableOpencodeSessions.size >= MAX_STABLE_SESSIONS) {
    stableOpencodeSessions.delete(stableOpencodeSessions.keys().next().value);
  }
  stableOpencodeSessions.set(key, { sessionId, lastUsed: Date.now() });
  return sessionId;
}

function bodyHasSessionHints(body) {
  try {
    if (!body || typeof body !== "object") return false;
    if (typeof body.session_id === "string" && body.session_id.trim()) return true;
    if (typeof body.conversation_id === "string" && body.conversation_id.trim()) return true;
    if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) return true;
    if (body.metadata && typeof body.metadata.user_id === "string" && body.metadata.user_id.trim()) return true;
    if (body.request && body.request.sessionId != null && String(body.request.sessionId) !== "") return true;
    const arr = Array.isArray(body.messages)
      ? body.messages
      : Array.isArray(body.input)
        ? body.input
        : null;
    if (arr) {
      let assistantText = "";
      for (const msg of arr) {
        if (msg?.role === "assistant") {
          const content = msg.content;
          if (typeof content === "string") assistantText += content;
          else if (Array.isArray(content)) {
            for (const part of content) assistantText += part?.text || part?.output || "";
          }
          if (assistantText.length >= 50) return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

// Strip the thinking suffix "model(level)" so registry lookups hit the base id.
function baseModelId(model) {
  return String(model || "").replace(/\([^()]+\)\s*$/, "").trim();
}

function isResponsesModel(model) {
  const base = baseModelId(model);
  return RESPONSES_MODELS.has(base) || isMuseSparkModel(base);
}

function isMessagesModel(model) {
  return MESSAGES_MODELS.has(baseModelId(model));
}

function firstUserText(body) {
  const arr = Array.isArray(body?.messages)
    ? body.messages
    : Array.isArray(body?.input)
      ? body.input
      : null;
  if (!arr) return "";
  for (const msg of arr) {
    if (msg?.role !== "user") continue;
    const content = msg.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") text += part;
        else if (typeof part?.text === "string") text += part.text;
      }
    }
    if (text.trim()) return text.trim();
  }
  return "";
}

// A per-connection fallback session id is not a conversation id. Key fresh
// conversations by their first user message so distinct chats do not share
// one upstream session, while retries and later turns of the same chat do.
function conversationFingerprint(body, clientTool = "") {
  const text = firstUserText(body);
  if (!text) return "";
  // 只 hash 首条 user 文本：纳入整段历史会让每一轮都变成新会话。
  return crypto.createHash("sha256")
    .update(`${normalizeString(clientTool)}\n${text}`)
    .digest("hex")
    .slice(0, 24);
}

function conversationSessionId(credentials, fingerprint) {
  return `${identityKey(credentials)}:conv:${fingerprint}`;
}

function resolveOpencodeSession(body, credentials, providerSessionId, clientTool, egressId = "", egressIp = "", { rotate = false } = {}) {
  // 会话 id 只用来吃上游的「每出口 40 个不同 session」闸：每个出口 IP 15 个，
  // IP 变即重建；IP 内每 10 次轮换一个，429 重试时强制换下一个。
  // 出口 IP 未知时按 egressId（端口）分组。
  return pickSessionForEgress(egressIp, egressId, { rotate });
}

function normalizeResponsesTools(body) {
  if (!Array.isArray(body.tools)) return;
  const validNames = new Set();
  body.tools = body.tools.filter((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
    const fn = tool.function && typeof tool.function === "object" && !Array.isArray(tool.function) ? tool.function : null;
    const rawName = typeof tool.name === "string" ? tool.name : (typeof fn?.name === "string" ? fn.name : "");
    const name = rawName.trim();
    if (!name) return false;
    const description = typeof tool.description === "string" ? tool.description : (typeof fn?.description === "string" ? fn.description : "");
    let parameters = (tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters))
      ? tool.parameters
      : (fn?.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? fn.parameters : { type: "object", properties: {} });
    if (parameters.type === "object" && !parameters.properties) parameters = { ...parameters, properties: {} };
    for (const k of Object.keys(tool)) delete tool[k];
    tool.type = "function";
    tool.name = name.slice(0, MAX_TOOL_NAME_LEN);
    if (description) tool.description = description;
    tool.parameters = parameters;
    validNames.add(tool.name);
    return true;
  });
  if (body.tool_choice && typeof body.tool_choice === "object" && !Array.isArray(body.tool_choice)) {
    if (body.tool_choice.type === "function") {
      const n = typeof body.tool_choice.name === "string" ? body.tool_choice.name.trim() : "";
      if (!n || !validNames.has(n)) delete body.tool_choice;
    }
  }
}

function sanitizeResponsesItems(body) {
  if (!Array.isArray(body.input)) return;
  body.input = body.input.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    // Strip prior-turn reasoning items: OpenCode Free uses public/pooled credentials
    // (`Bearer public`) routing to an upstream OpenAI/Console account pool.
    // OpenAI Responses API strictly enforces that reasoning `encrypted_content`
    // can only be decrypted by the exact caller/account that issued it; sending it
    // across different accounts or rotating proxy relays triggers:
    // [invalid_request_error] reasoning `encrypted_content` was not issued to this caller (400).
    // Furthermore, under stateless mode (store=false), omitting encrypted_content
    // causes OpenAI to reject the referenced reasoning item as "not found or was deleted".
    // Dropping prior reasoning items allows multi-turn conversations and tool-calling
    // loops to succeed cleanly.
    if (item.type === "reasoning") return false;
    delete item.encrypted_content;
    delete item.reasoning_encrypted_content;
    if (item.type === "function_call") {
      if (!item.name || typeof item.name !== "string" || item.name.trim() === "") return false;
      item.name = item.name.trim().slice(0, MAX_TOOL_NAME_LEN);
      item.call_id = clampResponsesCallId(item.call_id);
      item.arguments = coerceResponsesArguments(item.arguments);
      return true;
    }
    if (item.type === "function_call_output") {
      item.call_id = clampResponsesCallId(item.call_id);
      item.output = coerceResponsesOutput(item.output);
      return true;
    }
    return true;
  });
}

function normalizeOpencodeReasoning(model, body) {
  const current = body.reasoning;
  const currentReasoning = current && typeof current === "object" && !Array.isArray(current)
    ? current
    : null;
  const requestedEffort = typeof body.reasoning_effort === "string"
    ? body.reasoning_effort
    : currentReasoning?.effort;
  if (typeof requestedEffort !== "string") return;

  const cleanModel = baseModelId(model || body.model);
  const supportedLevels = getThinkingLevels("opencode", cleanModel);
  let effort = requestedEffort.toLowerCase().trim();
  if ((effort === "max" || effort === "ultra") && supportedLevels?.length && !supportedLevels.includes(effort)) {
    if (effort === "ultra" && supportedLevels.includes("max")) effort = "max";
    else if (supportedLevels.includes("xhigh")) effort = "xhigh";
  }

  body.reasoning = { ...currentReasoning, effort };
  if (!body.reasoning.summary) body.reasoning.summary = "auto";
  delete body.reasoning_effort;
}

// Chat Completions lane: the free backend validates reasoning_effort against the
// plain OpenAI enum (none|minimal|low|medium|high|xhigh|max) and answers 400
// "Invalid option" for anything else — including "auto", which adaptive thinking
// (Claude Code's thinking:{type:"adaptive"}) arrives as. Omitting the field lets
// the upstream pick its own default, which is what adaptive means; same rationale
// as the Responses path above, which rejects "unknown variant `auto`".
function dropAdaptiveReasoningEffort(body) {
  if (body?.reasoning_effort === "auto") delete body.reasoning_effort;
}

function cloneRequestBody(body) {
  if (body === null || typeof body !== "object") return body;
  if (typeof structuredClone === "function") {
    try { return structuredClone(body); } catch { }
  }
  try {
    return JSON.parse(JSON.stringify(body));
  } catch {
    return body;
  }
}

// ── P0-3：生产侧 429 的同口径复测 ──────────────────────────────────────────
// 探针侧 probe_warp.py:598-610 在 quota 之后换一代 session 复测一次，用「换会话」
// 排除上游对单次请求的门控；生产侧此前一见 FreeUsageLimitError 就报障，零复测，
// 于是同一个错误码有两套判决标准。这里只提供开关与「确实换过 session 的凭据」，
// 复测动作在 executeInner 的 429 首发之后、rotateEgress 之前。
// 默认关闭：OPENCODE_429_RESESSION_REPLAY=on 才启用，未验证前不改生产行为。
const RESESSION_REPLAY_ENV = "OPENCODE_429_RESESSION_REPLAY";
// replay 发生在 rotateEgress 之前，上游真把额度耗尽时它会一直等到上游回话，
// 直接吃掉 ROTATE_ATTEMPT_BUDGET_MS，换线重试首轮即 budget spent。给 replay
// 一个硬上限：到点放弃复测，把预算留给换线重试。
const RESESSION_REPLAY_TIMEOUT_MS = 8000;

export function resessionReplayEnabled(env = process.env) {
  const v = String(env?.[RESESSION_REPLAY_ENV] ?? "").trim().toLowerCase();
  return v === "on" || v === "1" || v === "true";
}

// 只换 session，不动出口，也**不动全局 epoch**：rotateSession() 会永久 bump 该
// egress 的会话代际，一次复测不该产生跨请求副作用。同一出口池 15 选 1 有 1/15 概率
// 抽回原值，撞了重抽最多 5 次；仍撞就放弃 —— 绝不拿「其实没换过 session」的
// 假复测去给结论盖章。nativeSession（调用方显式指定上游会话）时不能换。
// 只有 2xx 才证明首发是「单次门控误判」。403 是指纹被拒、5xx 是上游故障、
// 429 是确认额度耗尽 —— 这三类都不能跳过报障。抽成纯函数让判据有单测锁住。
export function isResessionReplaySuccess(status) {
  return Number.isInteger(status) && status >= 200 && status < 300;
}

export function makeResessionCredentials(prepared) {
  if (!prepared || typeof prepared !== "object") return null;
  if (nativeSession(prepared?.rawHeaders)) return null;
  const current = prepared[SESSION_FIELD];
  if (!current) return null;
  for (let i = 0; i < 5; i += 1) {
    const next = nextSessionInPreparedPool(prepared);
    if (next && next !== current) {
      return { ...prepared, [SESSION_FIELD]: next };
    }
  }
  return null;
}

const ERROR_TEXT_LIMIT = 8 * 1024;

// 503 的错误体可能是 SSE：.text() 会等到流结束才返回，把一次失败拖成分钟级。
// 合成 503 走 header 判定，真实上游 503 只读前 8KB 就取消。
async function readResponsePrefixText(response, limit = ERROR_TEXT_LIMIT) {
  try {
    const body = response.body;
    if (!body) return "";
    const reader = body.getReader();
    const chunks = [];
    let received = 0;
    while (received < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        chunks.push(Buffer.from(value));
        received += value.byteLength;
      }
    }
    try { await reader.cancel(); } catch { }
    return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
  } catch {
    return "";
  }
}

async function readResponseText(response) {
  try {
    return await response.clone().text();
  } catch {
    return "";
  }
}

// ── 请求级发送上下文（2026-11-25 第八轮裁决）─────────────────────────────
// 契约：**一个请求 = 一个发送序号空间**。挂在 args 的 symbol 属性上，
// 对象 spread 会连同 symbol 一起复制，因此 stallFreshLineContinue 触发的
// executeInner 重入、retryOnceAfterStall 的环外发送，都共享同一个序号。
const EGRESS_SEND_CTX = Symbol("asip.egressSendCtx");

export function egressSendCtxOf(args) {
  if (!args || typeof args !== "object") return { seq: 0, lastDoneN: null };
  if (!args[EGRESS_SEND_CTX]) {
    Object.defineProperty(args, EGRESS_SEND_CTX, {
      value: { seq: 0, lastDoneN: null },
      enumerable: true,   // 必须可枚举，否则 {...args} 不带过去
      configurable: true,
      writable: false,
    });
  }
  return args[EGRESS_SEND_CTX];
}

// 受控错误分类：**绝不写原始 message**（可能含 URL / 代理地址 / 凭据）。
// 裁决：截断不是脱敏，只能记有限枚举。
export function egressSendErrorReason(err) {
  const name = String(err?.name || "");
  if (name === "AbortError") return "aborted";
  if (name === "TimeoutError") return "timeout";
  if (name === "TypeError") return "network";
  if (name === "SyntaxError") return "bad_body";
  return "other";
}

export function emitEgressEvent(log, reqId, name, obj) {
  try {
    // log 是 Object.create(原 logger)，info 走原型链；info 缺失时退回 warn，
    // 绝不静默丢事件。
    const fn = log && (log.info || log.warn);
    if (fn) fn.call(log, name, JSON.stringify({ event: name, version: 1, req: reqId || null, ...obj }));
  } catch { /* 日志不得抛 */ }
}

export class OpenCodeExecutor extends BaseExecutor {
  constructor() {
    super("opencode", PROVIDERS.opencode);
  }

  // 429 的三发换线循环在本类 executeInner 里，基类不要再套一层（3×3 发），
  // 也不能由基类抢先记账 —— 记账必须落在真正承载这次 429 的那台闸上。
  handlesOwnEgress429() {
    return true;
  }

  prepareRequestCredentials({ body, credentials, providerSessionId, clientTool, egressId, egressIp, sessionRotate = false } = {}) {
    const sourceCredentials = credentials || {};
    const session = resolveOpencodeSession(body, sourceCredentials, providerSessionId, clientTool, egressId, egressIp, { rotate: sessionRotate });

    return {
      ...sourceCredentials,
      [SESSION_FIELD]: session,
    };
  }

  transformRequest(model, body, stream, credentials) {
    if (body && typeof body === "object" && model && !body.model) body.model = model;
    // Zen rejects non-streaming requests on free models with 403 FreeTierError;
    // always stream upstream and let the handler layer aggregate for non-stream clients.
    if (body && typeof body === "object") body.stream = true;
    if (isResponsesModel(model || body?.model) && body && typeof body === "object") {
      // ponytail: chỉ model đã xác nhận auto-only; mở allowlist khi có bằng chứng.
      if ("tool_choice" in body && body.tool_choice !== "auto"
        && this.config.quirks?.forceAutoToolChoiceModels?.includes(baseModelId(model))) {
        body.tool_choice = "auto";
      }
      const normalized = normalizeResponsesInput(body.input);
      if (normalized) body.input = normalized;
      if (!Array.isArray(body.input) || body.input.length === 0) {
        body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "..." }] }];
      }
      // Responses API names the output cap max_output_tokens and takes thinking
      // as reasoning:{effort,summary} — normalize the Chat fields at this boundary.
      if (body.max_output_tokens === undefined) {
        if (body.max_completion_tokens !== undefined) body.max_output_tokens = body.max_completion_tokens;
        else if (body.max_tokens !== undefined) body.max_output_tokens = body.max_tokens;
      }
      delete body.max_tokens;
      delete body.max_completion_tokens;
      normalizeOpencodeReasoning(model, body);
      body.stream = true;
      body.store = false;
      normalizeResponsesTools(body);
      sanitizeResponsesItems(body);
      // Free-tier fingerprint tools are required even when an agent client
      // already supplied tools. ZCode/Claude Code requests normally have
      // non-empty tool arrays; skipping cloaking here triggers 403 FreeTierError.
      applyFingerprintTools(body, true);
    } else if (body && typeof body === "object") {
      dropAdaptiveReasoningEffort(body);
      applyFingerprintTools(body, false, { claude: isMessagesModel(model || body?.model) });
    }
    return injectReasoningContent({ provider: this.provider, model, body });
  }

  // The free gate keys on the TLS ClientHello: Bun (the sidecar) is served, while
  // undici's OpenSSL ClientHello is answered with a quota-shaped 429. So the lane
  // always prefers the sidecar; when the sidecar is down and no proxy is
  // configured, OPENCODE_TLS_FALLBACK=on lets wreq-js send the same cipher list.
  // Otherwise we answer a retryable 503. 带 vercel relay 时留意：proxyAwareFetch 的
  // relay 分支在解析 proxyUrl 之前就 return，directFetch 会被忽略 —— 那种情况下这条
  // 兜底并没有生效，请求仍以 undici 的 ClientHello 走 relay。
  async execute(args) {
    // 请求级发送上下文在这里建号：下面 executeInner 会用 {...args} 展开，
    // 符号属性随 spread 复制，于是 stall 重放（retryOnceAfterStall）拿到的
    // 仍是同一个序号空间，不会从 0 重来。
    const ctx = egressSendCtxOf(args);
    try {
      // 在 transformRequest 之前留一份原始 body：无首字节超时的重试要重放请求，
      // 而 transformRequest 是就地改（打指纹、改工具名），拿改过的再跑一次会二次打指纹 → 403。
      const replayBody = cloneRequestBody(args.body);
      // executeInner 里才解析得出出口，会话 id 又依赖出口（translateSessionId 的 key 含
      // egressId）。用 holder 把它实际用过的凭据带出来，重试才不会换一个新会话 ——
      // 上游按会话+指纹双重校验，换会话可能直接 403。
      const usedCredentials = {};
      const result = await this.executeInner({ ...args, usedCredentials });
      const replayCredentials = usedCredentials.value || args.credentials;
      // 重试用 executeInner 包过的 logger：那条 warn 必须带同一个 req= 才能串起来。
      const replayArgs = { ...args, log: usedCredentials.log || args.log, body: replayBody, credentials: replayCredentials };
      const replayContext = {
        requestStartedAt: usedCredentials.requestStartedAt || 0,
        failedEgress: usedCredentials.requestEgress || null,
        failedEgressSince: usedCredentials.requestEgressSince || null,
        proxyUrl: usedCredentials.requestProxyUrl || null,
      };
      const _final = (await this.retryOnceAfterStall(result, replayArgs, replayContext)) ?? result;
      // 标准 Fetch 语义：只有 2xx 算成功。3xx（未跟随）/4xx/5xx 都是失败终态，
      // 无 response 也是失败。不再用 status<400 的粗糙比较。
      ctx.finalOk = Boolean(_final?.response?.ok);
      if (!ctx.finalOk && !ctx.stopReason) {
        ctx.stopReason = _final?.response
          ? "http_" + _final.response.status
          : "no_response";
      }
      return _final;
    } catch (err) {
      // 抛异常也是「请求终止」：finalOk 保持 false，原因记 thrown。
      ctx.finalOk = false;
      if (!ctx.stopReason) ctx.stopReason = "thrown";
      throw err;   // 不改变控制流
    } finally {
      // 全请求（含外层 stall replay）所有发送都已结束，此刻才发 terminal：
      // 保证「失败必发 + 至多一条 + 必为最后一条」。
      // 只有「最终确实失败」才发：stall 重放可能把一次失败救成 200，
      // 此时 stopReason 是旧的，不能凭它给成功请求发终止事件。
      // finalOk 为 false 即「最终失败且不再发送」——所有 return 路径（含
      // 403 no_rotate / 5xx / first no_response）都必然落到这里，不再依赖
      // 各分支是否记得设置 stopReason（第九轮审查的两个反例）。
      if (!ctx.finalOk && !ctx.terminalDone) {
        ctx.terminalDone = true;
        const _nowT = Date.now();
        const _started = ctx.startedAt || _nowT;
        emitEgressEvent(args.log, args.reqId, "EGRESS_TERMINAL", {
          after_n: ctx.lastDoneN,
          first429_ms: ctx.first429At ? _nowT - ctx.first429At : null,
          first429_offset_ms: ctx.first429At ? ctx.first429At - _started : null,
          req_ms: _nowT - _started,
          outcome: "stopped",
          stop: ctx.stopEnum || null,
          detail: ctx.stopReason,
        });
      }
    }
  }

  /**
   * 无首字节超时既可能是 sidecar 死连接，也可能是当前出口悬挂。
   * 先让 asip 同步换线，再用新 generation 重放一次；asip 不可用或拒绝换线时，
   * 仍保留原出口新连接重试。只重试一次，避免并发超时放大成换线/请求风暴。
   */
  /**
   * stall 收场后的「fresh-in-hand 续试」（2026-11-16 主人「有没有走到兜底」复盘）。
   * 二击上报的 rotateEgress 顺带换出的新线不再弃单——60ed7ad7/5ac82cf3 的
   * 「只上报、不再重试」把 daemon 刚给的新线丢掉（2026-11-16 本窗 21 例双杀
   * 弃单时手里有线；第七闸口兜底触发条件挂在 429 收场上，stall 收场永远走不到）。
   * 这里是换线首打不是重放：不同出口，无「重放→换线→重放」拥塞放大；每个
   * 收场点最多一发，环防护沿用 executeInner 的 triedEgress/预算/MAX_ROTATE
   * 封顶（executeInner 不重入 retryOnceAfterStall，重放全程仍只有一趟）。
   * 死线黑名单/A2 快速失败与 replay-429 续试同口径；daemon 拿不出新线才
   * 按原样牺牲（无闸口可用，合理失败）。
   */
  async stallFreshLineContinue({
    args, label, strikeNext, deadUrls, deadEgresses, failedEgress, accountingProxyUrl,
  }) {
    const targetUrl = strikeNext?.switchToUrl || null;
    const targetEgress = strikeNext?.switchToEgress || null;
    const targetNode = strikeNext?.switchToNode || null;
    // egressStillCurrent veto（与 replay-429 续试同口径）：daemon 回包
    // active_egress 仍是失败地址（IP 回收/台账旧记录），同口重连必然还是它，
    // 不算「线已移走」。
    const stillCurrent = Boolean(strikeNext?.activeEgress)
      && strikeNext.activeEgress === (targetEgress || failedEgress || null);
    const freshUrl = Boolean(targetUrl) && !deadUrls.has(targetUrl)
      && !(targetEgress && deadEgresses.has(targetEgress));
    const freshEgress = Boolean(targetEgress) && !deadEgresses.has(targetEgress);
    const freshNode = Boolean(targetNode);
    const lineMoved = strikeNext?.reason === "already_retired" && !stillCurrent;
    if (strikeNext?.restartRequired
        || !(freshUrl || freshEgress || freshNode || lineMoved)) {
      return null;
    }
    args.log?.warn?.(
      "EGRESS",
      `${label} -> fresh-line continue on ${targetNode || targetUrl || targetEgress || "same-port (already_retired)"} (no sacrifice)`,
    );
    if (lineMoved && !freshUrl) {
      invalidateEgressConnections(accountingProxyUrl);
    }
    let nextArgs = {
      ...args,
      body: cloneRequestBody(args.body) || args.body,
      usedCredentials: {},
      proxyOptions: targetUrl
        ? { ...(args.proxyOptions || {}), url: targetUrl, enabled: true }
        : args.proxyOptions,
    };
    // 跨出口/跨节点必须重建会话凭据（与重放步同款：固定 session 跨 IP 复用
    // 会触上游全局拉黑）；同口换出口（lineMoved）沿用原凭据，重连即新出口。
    const movedEgress = targetEgress || targetNode || null;
    if (movedEgress && !deadEgresses.has(movedEgress)) {
      try {
        nextArgs = {
          ...nextArgs,
          credentials: this.prepareRequestCredentials({
            ...args,
            egressId: targetUrl || accountingProxyUrl || "asip-rotated",
            egressIp: movedEgress,
            sessionRotate: true,
          }),
        };
      } catch {
        // 保底沿用旧凭据：总好过放弃续试。
      }
    }
    return await this.executeInner(nextArgs);
  }

  async retryOnceAfterStall(result, args, context = {}) {
    if (result?.response?.status !== 503) return null;
    if (result.response.headers.get("x-transport-error-type") !== "synthetic") return null;
    const failure = result.response.headers.get("x-transport-failure") || "";
    if (!TRANSPORT_REPLAY_FAILURES.has(failure)) return null;
    if (!args?.body) return null;

    let rotation = null;
    if (asipRotationEnabled()) {
      rotation = await rotateEgress("transport", {
        signal: args?.signal,
        requestStartedAt: context.requestStartedAt || 0,
        failedEgress: context.failedEgress || null,
        failedEgressSince: context.failedEgressSince || null,
        proxyUrl: context.proxyUrl || null,
        reqId: args?.reqId,
      });
    }
    invalidateEgressConnections(context.proxyUrl, rotation?.switchToUrl);
    // （2026-11-16 定标：同线重放 4/31=13% 救回、真换线 11/22=50%。「rotate
    // 没换线就不重放」= 「停滞即换线」提案，会推翻「绝不再重放/declined 保
    // 同线重放/无闸口 429 合理漏出」等复盘契约，留主人拍板，这里不顺手改。）
    args.log?.warn?.(
      "EGRESS",
      `transport stall (${failure}) -> retry once on fresh connection`
      + (rotation ? ` after asip rotation (${rotation.reason})` : " (asip unavailable)")
      + ` with >=${Math.round(OPENCODE_TRANSPORT_CONFIG.headerTimeoutReplayMs / 1000)}s header budget (scaled by body size)`,
    );
    // 直接走 BaseExecutor：再回 executeInner 会把 429/asip 逻辑重跑一遍。
    // replayBudget：这一趟是「换线后的第二次机会」，asip 经常判「出口正常」不换
    // 线（它的探针是小请求，小请求能过、大请求挂着），于是出口地址没变；再按
    // 首次的 20s 判死就是把同一次失败重演一遍（实测 43s = 20+20 后 503）。
    // 多端口：asip 给了健康备槽时必须真的改走它，否则 transport 重试仍撞旧端口。
    // 跨出口重放必须重建会话凭据：首发 session 属于旧出口（translateSessionId
    // 的 key 含 egressId），带到新出口 = 固定 session 跨 IP 复用，触上游全局
    // 拉黑。与 429 换线重试同款（prepareRequestCredentials + sessionRotate）。
    // 同出口重放仍用原凭据（execute() 注释：重新 prepare 会因缺 egressId
    // 算出另一个会话 id）。
    const movedEgress = rotation?.switchToEgress || rotation?.switchToNode || null;
    // 跨出口重放成功重建凭据后，body/session 属于新出口而非原线 ——
    // 后面的 borrowed 判据必须看这个标记，不能只看端口是否变了。
    let credsRebuilt = false;
    if (movedEgress && movedEgress !== (context?.failedEgress || null)) {
      try {
        args = {
          ...args,
          credentials: this.prepareRequestCredentials({
            ...args,
            egressId: rotation.switchToUrl || "asip-rotated",
            egressIp: movedEgress,
            sessionRotate: true,
          }),
        };
        credsRebuilt = true;
      } catch {
        // 保底沿用旧凭据：总好过放弃重放。credsRebuilt 保持 false，
        // 后面 borrowed 判据会把这发当借道（body/session 确实还是原线的）。
      }
    }
    const replayStartedAt = Date.now();
    const _ctxStall = egressSendCtxOf(args);
    let replayResult = null;
    try {
      replayResult = await super.execute({
        ...args,
        replayBudget: true,
        proxyOptions: rotation?.switchToUrl
          ? { ...(args.proxyOptions || {}), url: rotation.switchToUrl, enabled: true }
          : args.proxyOptions,
      });
    } catch (err) {
      emitEgressEvent(args?.log, args?.reqId, "EGRESS_SEND_ERROR", {
        phase: "stall_replay",
        n_next: _ctxStall.seq,
        reason: egressSendErrorReason(err),
      });
      throw err;
    }
    // 环外重放同样属于本请求的发送基数（第八轮裁决：契约是请求级）。
    if (replayResult?.response) {
      const _nStall = _ctxStall.seq++;
      const _nowStall = Date.now();
      emitEgressEvent(args?.log, args?.reqId, "EGRESS_ATTEMPT", {
        n: _nStall,
        phase: "stall_replay",
        first429_ms: null,
        first429_offset_ms: null,
        req_ms: _nowStall - replayStartedAt,
        up: replayResult.response.status,
        tr: "bun",
        src: null,
        dst: null,
        gen: null,
        gen_dst: null,
        reason: null,
        outcome: replayResult.response.status === 429 ? "retry" : "success",
        stop: null,
        detail: null,
      });
      _ctxStall.lastDoneN = _nStall;
    } else {
      emitEgressEvent(args?.log, args?.reqId, "EGRESS_SEND_ERROR", {
        phase: "stall_replay",
        n_next: _ctxStall.seq,
        reason: "no_response",
      });
    }
    // 重放结局成对标记（2026-11-15 主人：逻辑链必须完整）：begin 有
    // 「retry once on fresh connection」，这里补 result——status/耗时，按 req=
    // 把「stall -> replay -> 结局」链拼全；saved/wasted 的判定只认这条。
    args.log?.warn?.(
      "EGRESS",
      `replay result req=${args?.reqId || "?"} status=${replayResult?.response?.status ?? "none"}`
      + ` in ${Date.now() - replayStartedAt}ms`,
    );
    // 重放走的是 BaseExecutor，绕开了 executeInner 里的 429 处置链。若不在这里
    // 补一次记账，「transport 卡住 → 秒切 → 重放撞 429」这条路径上的失败对系统
    // 零影响：目标出口既不标脏、目标端口也不冷却，随后几分钟会被反复复用
    // （2026-11-10 21:22 实测：同一 /128 被复用 ≥4 次、6分47秒后才被别的请求拉黑）。
    // 只报障记账、绝不再同线重放（重放全程仅一次）；429 且有新闸口时续试走
    // executeInner 的换线环（首发语义），环路防护由该环的 triedEgress/预算/封顶
    // 承担，不会形成「重放 → 换线 → 重放」循环。
    // proxyUrl 取重放真正走的那台闸：换了端口就是 switchToUrl，没换就是原端口。
    // rotateEgress("rate429") 内部已自带 markAsipProxyCooling(proxyUrl)，
    // asip 侧 finally 也会按既定口径起后台修，这里不重复实现。
    const accountingProxyUrl = rotation?.switchToUrl || context?.proxyUrl || null;
    // 记账回包里的「下一条线」。429 处置续试（零漏出目标）要用它判断有没有
    // 新闸口可走，所以提出到 try 外面。
    let replay429Next = null;
    if (replayResult?.response?.status === 429 && rotation && accountingProxyUrl) {
      try {
        const replayRetryAfterMs = parseRetryAfterMs(
          replayResult.response.headers,
          await readResponseText(replayResult.response),
        );
        replay429Next = await rotateEgress("rate429", {
          signal: args?.signal,
          requestStartedAt: replayStartedAt,
          failedEgress: rotation.switchToEgress || context?.failedEgress || null,
          proxyUrl: accountingProxyUrl,
          reqId: args?.reqId,
          retryAfterMs: replayRetryAfterMs || 0,
          // 借道 = body/session 属于原线 + 打到了非原端口。跨出口重放已
          // sessionRotate 重建凭据（credsRebuilt=true）时不再是借道 ——
          // 这发 429 是被借端口自己额度耗尽，必须标脏。
          borrowed: !credsRebuilt
            && Boolean(rotation.switchToUrl)
            && rotation.switchToUrl !== context?.proxyUrl,
        });
        args.log?.warn?.(
          "EGRESS",
          `replay 429 -> accounting on ${accountingProxyUrl} (${replay429Next?.reason ?? "no-reply"}); no second replay`,
        );
      } catch (error) {
        args.log?.warn?.("EGRESS", `replay 429 accounting failed: ${error?.message ?? String(error)}`);
      }
      // 零漏出续试（2026-11-14 用户目标「有闸口可用时 0 生产 429 打出」）：
      // 429 是额度证据，不是拥塞证据 —— 上面「只重放一次」的风暴防护管的是
      // transport 停滞（超时重发会放大拥塞），不适用这里。记账若拿到了新端口
      // /新出口（= 有闸口可用），就回 executeInner 走正常首发+换线环继续试，
      // 不再把 429 牺牲给客户端；拿不到新线才按原样交回（无闸口，属合理漏出）。
      // 「绝不再重放」不变：回 executeInner 是首发+换线环（其内 triedEgress
      // 防同址白打、ROTATE_ATTEMPT_BUDGET_MS 限总时长、MAX_ROTATE_ATTEMPTS
      // 封顶），不会形成「重放 → 换线 → 重放」循环，重放全程仍只有一次。
      // body 从克隆快照再克隆：transformRequest 会就地改（打指纹/改工具名）。
      // 本请求已死过的端口/出口全部进黑名单（首发 stall 的 + 重放 429 的）。
      // 2026-11-15 21:58 whwgchb0g 复盘：首发 7895/HKG-155 stall 20.7s、重放
      // 7892/ORD-186 吃 429，记账回包把 next 指回 7895/HKG-155（daemon 小请求
      // 探针判它 OK，大请求挂着）。旧 freshEgress 的 `||` 只对比重放这一步的
      // 失败出口（rotation.switchToEgress），把首发失败出口甩掉了，已死线被
      // 当新线放行 → 同线再 stall 20.7s → 49s 后 503。黑名单只挡同死口同死
      // 出口的白打：端口撞过但出口真换了（already_retired 语义）由
      // replayLineMoved 兜底，不受黑名单影响。
      const deadUrls = new Set([context?.proxyUrl, accountingProxyUrl].filter(Boolean));
      const deadEgresses = new Set([
        context?.failedEgress,
        rotation?.switchToEgress,
      ].filter(Boolean));
      const targetUrl = replay429Next?.switchToUrl || null;
      const targetEgress = replay429Next?.switchToEgress || null;
      const freshUrl = Boolean(targetUrl) && !deadUrls.has(targetUrl)
        && !(targetEgress && deadEgresses.has(targetEgress));
      const freshEgress = Boolean(targetEgress) && !deadEgresses.has(targetEgress);
      // already_retired 也算有线可走（与主环 lineMoved 同口径）。
      // already_retired = daemon 确认 429 追的出口在请求发出之后已被换走，
      //   同端口重连即新出口，不必烧新线。主环 lineMoved 有此判据，
      //   重放路径之前漏了（2026-11-14 回潮 leak 10/10 全是这条）。
      // egressStillCurrent veto（与主环同口径）：daemon 回包 active_egress 仍
      //   是失败地址（IP 回收/台账旧记录），重连必然还是它，不算"线已移走"。
      const replayFailedEgress = rotation.switchToEgress || context?.failedEgress || null;
      const replayEgressStillCurrent = Boolean(replay429Next?.activeEgress)
        && replay429Next.activeEgress === (replay429Next?.switchToEgress || replayFailedEgress || null);
      // line_ok 不算：主环对 line_ok 由 repeatsEgress 拒绝重试（同址白打），
      //   replay 路径同口径 —— 同出口重试必然还是同一个 429。
      const replayLineMoved = replay429Next?.reason === "already_retired" && !replayEgressStillCurrent;
      if (!replay429Next?.restartRequired && (freshUrl || freshEgress || replayLineMoved)) {
        args.log?.warn?.(
          "EGRESS",
          `replay 429 -> continue on ${freshUrl ? replay429Next.switchToUrl : freshEgress ? replay429Next.switchToEgress : "same-port (already_retired)"} (no sacrifice)`,
        );
        // already_retired：旧出口已退役，同端口连接池里 socket 还挂在旧隧道
        // 上，必须清掉让 executeInner 重连拿到新出口（与主环 lineMoved 后
        // invalidateEgressConnections 同口径）。line_ok 不清——线没换。
        if (replay429Next?.reason === "already_retired" && !replayEgressStillCurrent && !freshUrl) {
          invalidateEgressConnections(accountingProxyUrl);
        }
        const continued = await this.executeInner({
          ...args,
          body: cloneRequestBody(args.body) || args.body,
          usedCredentials: {},
          proxyOptions: freshUrl
            ? { ...(args.proxyOptions || {}), url: replay429Next.switchToUrl, enabled: true }
            : args.proxyOptions,
        });
        // 修 B（2026-11-15 whwgchb0g）：续试重入后的失败同样要留痕 —— 它就是
        // line_ok 二击出局的「第二击」。旧实现直接 return，synthetic 503 不上报，
        // 计数器永远停在 1，trap 线（小请求探针过、大请求挂着）靠 30 分钟探针
        // 缓存连吃下一个请求。只上报、不再重试（重放全程仍只有一趟续试）。
        const continuedFailure = continued?.response?.status === 503
          ? (continued.response.headers.get("x-transport-failure") || "") : "";
        const continuedStalled = continued?.response?.status === 503
          && continued.response.headers.get("x-transport-error-type") === "synthetic"
          && TRANSPORT_REPLAY_FAILURES.has(continuedFailure);
        if (continuedStalled && asipRotationEnabled()) {
          try {
            const strikeNext = await rotateEgress("transport", {
              signal: args?.signal,
              requestStartedAt: replayStartedAt,
              failedEgress: targetEgress || rotation?.switchToEgress || context?.failedEgress || null,
              failedEgressSince: null,
              proxyUrl: targetUrl || accountingProxyUrl,
              reqId: args?.reqId,
            });
            args.log?.warn?.(
              "EGRESS",
              `continue stalled (${continuedFailure}) -> 2nd strike reported to asip on ${targetUrl || accountingProxyUrl}`,
            );
            // 零 503 牺牲（2026-11-16）：与 replay-stalled 同款，新线不再弃单。
            const freshContinued = await this.stallFreshLineContinue({
              args,
              label: `continue stalled (${continuedFailure})`,
              strikeNext,
              deadUrls: new Set([context?.proxyUrl, accountingProxyUrl, targetUrl].filter(Boolean)),
              deadEgresses: new Set([context?.failedEgress, rotation?.switchToEgress, targetEgress].filter(Boolean)),
              failedEgress: targetEgress || rotation?.switchToEgress || context?.failedEgress || null,
              accountingProxyUrl: targetUrl || accountingProxyUrl,
            });
            if (freshContinued) return freshContinued;
            args.log?.warn?.(
              "EGRESS",
              `continue stalled (${continuedFailure}) -> no further retry (no fresh line in hand)`,
            );
          } catch (error) {
            args.log?.warn?.("EGRESS", `continue stall accounting failed: ${error?.message ?? String(error)}`);
          }
        }
        return continued;
      }
      // 修 A2：daemon 把 next 指回了本请求已经死过的线（首发 stall 或重放 429
      // 的口/出口）却又不是 already_retired 语义 —— 重试它必然是同一次失败的
      // 重演（whwgchb0g 实测：再 stall 20.7s，49s 才 503）。零 429 目标下也不
      // 把上游 429 原样交回（它带的是死出口的 Retry-After，客户端会被误导长退
      // 避）：直接以首发那次的 synthetic 503 快速失败，可重试、无毒。
      const targetDiesInRequest = Boolean(
        (targetUrl && deadUrls.has(targetUrl)) || (targetEgress && deadEgresses.has(targetEgress)),
      );
      if (targetDiesInRequest) {
        args.log?.warn?.(
          "EGRESS",
          `replay 429 -> daemon next ${targetUrl || "?"} (${targetEgress || "?"}) already died in-request; fail fast with stall 503 (no dead-line retry, no 429 leak)`,
        );
        return result;
      }
    }
    // 重放的 transport 失败同样要留痕（与上面 429 记账同一动机：失败若对系统
    // 零影响，坏出口会被继续复用）。它同时是 line_ok 二击出局的「第二击」——
    // daemon 原设计「重放失败即 503，第 2 击正常换线」（_rotate_slot_once D1
    // 注释）依赖这一击被上报；不上报则计数器永远停在 1，坏线靠 30 分钟探针
    // 缓存连吃下一个请求（2026-11-14 12:36 wfwy8vx94 实测 81s 零换线）。
    // 只上报、不重放：上面「绝不再重放」的环路防护原样保留，请求仍按原设计
    // 牺牲（最多 1 个/坏线），受益的是下一个请求。口径与重放入口同一集合
    // （首字节前的三类失败）：caller-aborted 本就不在集合里——那是客户端自己
    // 断开，不是线路坏的证据，不能拿它去 strike 线路。
    const replayFailureType = replayResult?.response?.status === 503
      ? (replayResult.response.headers.get("x-transport-failure") || "") : "";
    const replayStalledAgain = replayResult?.response?.status === 503
      && replayResult.response.headers.get("x-transport-error-type") === "synthetic"
      && TRANSPORT_REPLAY_FAILURES.has(replayFailureType);
    if (replayStalledAgain && asipRotationEnabled() && accountingProxyUrl) {
      try {
        const strikeNext = await rotateEgress("transport", {
          signal: args?.signal,
          requestStartedAt: replayStartedAt,
          failedEgress: rotation?.switchToEgress || context?.failedEgress || null,
          failedEgressSince: null,
          proxyUrl: accountingProxyUrl,
          reqId: args?.reqId,
        });
        args.log?.warn?.(
          "EGRESS",
          `replay stalled (${replayFailureType}) -> 2nd strike reported to asip on ${accountingProxyUrl}`,
        );
        // 零 503 牺牲（2026-11-16）：二击上报顺带换出的新线不再弃单。
        const freshContinued = await this.stallFreshLineContinue({
          args,
          label: `replay stalled (${replayFailureType})`,
          strikeNext,
          deadUrls: new Set([context?.proxyUrl, accountingProxyUrl].filter(Boolean)),
          deadEgresses: new Set([context?.failedEgress, rotation?.switchToEgress].filter(Boolean)),
          failedEgress: rotation?.switchToEgress || context?.failedEgress || null,
          accountingProxyUrl,
        });
        if (freshContinued) return freshContinued;
        args.log?.warn?.(
          "EGRESS",
          `replay stalled (${replayFailureType}) -> no second replay (no fresh line in hand)`,
        );
      } catch (error) {
        args.log?.warn?.("EGRESS", `replay stall accounting failed: ${error?.message ?? String(error)}`);
      }
    }
    return replayResult;
  }

  async executeInner(args) {
    const { model, stream, credentials } = args;
    // 请求发出时刻。asip 拿它回溯「这条 429 发出时走的是哪条线」，避免把坏账
    // 记到换线之后的新线上。定义在方法开头：下面两个 rotateEgress 调用点都要用，
    // 定义在原处（约 130 行之后）会让前面那处拿不到。
    // 请求级发送上下文：重入（stall 重放）时接着上次的序号数，不归零。
    // 必须定义在方法最前面 —— 本地冷却预换线那处记账在下面几百行之前就会用到。
    const ctx = egressSendCtxOf(args);
    const nextSendN = () => ctx.seq++;
    const _portOf = (u) => {
      const m = /:(\d+)\/?$/.exec(String(u || "").trim());
      return m ? Number(m[1]) : null;
    };
    const _emitG = (name, obj) => emitEgressEvent(log, args?.reqId, name, obj);
    // 请求级终止事件：全函数**最多一条**，且必须是整条事件流的最后一条。
    // 放在函数尾部的收场点调用，避免「宣布终止之后又发了一发」。
    // 只记原因，**不在这里发事件**：executeInner 之后外层 execute() 还可能
    // 做一次 stall replay 发送。terminal 必须等全请求所有发送都结束才发，
    // 所以它只能是整条事件流的最后一条（第八轮审查阻断项 3）。
    const emitStopOnce = (detail, stopEnum = null) => {
      if (ctx.stopReason) return;
      ctx.stopReason = detail || "stopped";
      if (stopEnum) ctx.stopEnum = stopEnum;
    };

    const requestStartedAt = Date.now();
    ctx.startedAt = requestStartedAt;
    // 首次上游 429 的时刻，**仅用于诊断**（EGRESS_ATTEMPT 的 first429_* 字段）。
    // 换线预算改用 rotateStartedAt（进入换线阶段才起算），
    // 见 ROTATE_ATTEMPT_BUDGET_MS 的注释与行为修复裁决。
    let first429At = 0;
    // 这条请求打通的那个出口地址（asip 上一次回给我们的）。429 时原样带回，
    // 让 asip 对照自己的换线表判断「它是不是在本次请求之后被换走了」 ——
    // 是就不用再烧一条新线，重连即可。proxy 模式下客户端探不到这个地址
    // （identifyFixedEgress 对 proxy/relay 一律 ip:null），只能由 asip 给。
    // 按端口取，不用进程级快照：那个值会被并发请求覆写（实测 52% 的报障地址
    // 与本槽出口不在同一个 /64），传给 asip 会误判 already_retired 并罚错线。
    const requestProxyUrl = args.proxyOptions?.url
      || args.proxyOptions?.connectionProxyUrl || null;
    const requestLine = await asipEgressForPort(requestProxyUrl, { signal: args.signal });
    const requestEgress = requestLine.egress;
    // A switch_* field is only evidence of a new route when it differs from
    // the request's current port/node/egress. line_unknown must not turn a
    // same-target echo into permission to replay on the failed route.
    const hasDistinctSwitchTarget = (decision) => Boolean(
      (decision?.switchToUrl
        && (!requestProxyUrl || decision.switchToUrl !== requestProxyUrl))
      || (decision?.switchToNode
        && (!requestLine.tag || decision.switchToNode !== requestLine.tag))
      || (decision?.switchToEgress
        && (!requestEgress || decision.switchToEgress !== requestEgress))
    );
    // 会话池的出口身份：常规闸口用真实 /128；第七闸口没有 IP，用池节点 tag。
    const requestEgressKey = requestLine.egress || requestLine.tag || "";
    // 那个地址是什么时候接上的。单有地址分不清「已经切走」和「切走之前发出的
    // 429」—— 前者重连即可，后者必须真换线。带上接入时刻，asip 才能判断这个
    // 缓存值在请求发出时是否已经就位。
    const requestEgressSince = requestLine.since;
    // Every warn this request emits carries its short id, so the EGRESS lines
    // (rotate / cooling) and the final ERROR can be stitched together without
    // guessing from timestamps. Call sites stay untouched.
    const log = tagWarnWithRequest(args.log, args.reqId);
    const proxyOptions = args.proxyOptions || null;

    let targetUrl;
    try {
      targetUrl = this.buildUrl(model, stream, 0, credentials);
    } catch {
      targetUrl = this.config.baseUrl;
    }

    let egress;
    try {
      egress = await resolveEgress({
        targetUrl,
        proxyOptions,
        forceProbe: hasActiveDirectCooldown(),
      });
    } catch (error) {
      log?.debug?.("EGRESS", `resolve failed, failing open: ${error.message}`);
      egress = {
        id: DIRECT_EGRESS_ID,
        kind: "direct",
        confirmed: false,
        ip: null,
        proxyUrl: null,
        relayUrl: null,
      };
    }

    const cooldown = getEgressCooldown(egress);
    if (cooldown && egress.confirmed) {
      // 本地拒绝之前先换一次出口。这里一旦拒绝就是「回带 retry-after 数十小时」
      // 的死锁 —— 后续请求全被本地拦掉，根本走不到下面 429 重试分支。
      // 实测这就是服务不可用的直接原因。
      const rotated = await rotateEgress("rate429", {
        signal: args?.signal,
        requestStartedAt,
        failedEgress: requestEgress,
        failedEgressSince: requestEgressSince,
        proxyUrl: egress?.proxyUrl || null,
        reqId: args?.reqId,
      });
      // 只有真换过线才清冷却 / 重建连接 / 重试。asip 的没换线理由要分开看：
      //   ok / coalesced / too_frequent —— 换线发生在 gap 内（coalesce_ms=800ms；
      //   gap = rate429_guard_sec / 线数）。手里这条连接挂在刚被换下的旧线上，
      //   必须重建后再试一次。
      //   no_warm_standby —— 这次一条线都没换，连接还在原来的隧道上。清冷却等于
      //   抹掉「这个出口刚被拦」的记录，重试必然再 429，只是多烧一次上游。
      //   放它落下去走下面返回 429 + 封顶 retry-after。
      // 白名单而不是黑名单：reason 是 asip 那边的开放词表（还有 timeout /
      // unauthorized / internal_error / unknown…），黑名单每漏一个就等于
      // 「没换线也当换过了」。
      // already_retired 是同一件事的另一面：asip 没换线，但那条隧道**已经**在
      // 这条请求之后被换掉了，手里这条连接还挂在它上面，重连一次就够。
      // line_ok：asip 用同一份指纹实测这条线仍然可用，明确没换线。按 asip
      // 结论重连一次、在同一出口上重试，比换掉一条还能用的线划算。
      // （当前 asip 主链路已不再返回 line_ok，留着是兼容旧版回包。）
      const ROTATED_REASONS = ["ok", "coalesced", "too_frequent",
        "already_retired", "line_ok",];
      // line_unknown 的 switched_at 是旧槽位保留的历史值，不证明本次请求
      // 期间真的切过线。只有显式给出目标端口/节点/出口时才允许重试。
      const hasExplicitSwitchTarget = hasDistinctSwitchTarget(rotated);
      // restartRequired 一票否决：没有可用闸口时不要重连重试，本进程马上要
      // 自重启，重试只会打在刚烧掉的原端口上、还撞上进程退出。
      const rotateHappened = ROTATED_REASONS.includes(rotated.reason)
        && !rotated.restartRequired
        && (!rotated.lineUnknown || hasExplicitSwitchTarget);
      if (rotateHappened) {
        // Bun sidecar 按 proxy 复用 FetchSession，换 selector 不会动已建连接；
        // 换一个 generation 让它重建 session，否则重试还走旧隧道。
        invalidateEgressConnections(requestProxyUrl, rotated.switchToUrl);
        resetEgressState();
        log?.warn?.(
          "EGRESS",
          "asip rotated (" + rotated.reason + ") before local 429 -> retry on fresh egress"
        );
        const retryPrepared = this.prepareRequestCredentials({
          ...args,
          egressId: rotated.switchToUrl || "asip-rotated",
          egressIp: rotated.switchToEgress || rotated.switchToNode
            || rotated.activeEgress || rotated.activeTag || "",
          sessionRotate: true,
        });
        let retried = null;
        try {
          retried = await super.execute({
            ...args,
            log,
            credentials: retryPrepared,
            // asip 指定了另一台 sing-box：这次重试改走它，别在原端口上再撞一次。
            proxyOptions: rotated.switchToUrl
              ? { ...proxyOptions, url: rotated.switchToUrl, enabled: true }
              : proxyOptions,
          });
        } catch (err) {
          _emitG("EGRESS_SEND_ERROR", {
            phase: "cooldown_retry",
            n_next: ctx.seq,
            reason: egressSendErrorReason(err),
          });
          throw err;
        }
        // 本地冷却预换线这一发也要计入基数（旧实现完全隐身）。
        {
          const _nc = retried?.response ? nextSendN() : null;
          if (_nc === null) {
            _emitG("EGRESS_SEND_ERROR", { phase: "cooldown_retry", n_next: ctx.seq, reason: "no_response" });
          } else {
            const _nowC = Date.now();
            _emitG("EGRESS_ATTEMPT", {
              n: _nc,
              phase: "cooldown_retry",
              first429_ms: first429At ? _nowC - first429At : null,
              first429_offset_ms: first429At ? first429At - requestStartedAt : null,
              req_ms: _nowC - requestStartedAt,
              up: retried.response.status,
              tr: "bun",
              src: _portOf(requestProxyUrl),
              dst: _portOf(rotated.switchToUrl),
              gen: generationFor(requestProxyUrl),
              gen_dst: rotated.switchToUrl ? generationFor(rotated.switchToUrl) : null,
              reason: null,
              outcome: retried.response.status === 429 ? "retry" : "success",
              stop: null,
              detail: null,
            });
            ctx.lastDoneN = _nc;
          }
        }
        if (args.usedCredentials) {
          // 后续若因 503 进入 execute() 的重放，必须知道刚发到的是目标端口。
          if (rotated.switchToUrl) args.usedCredentials.requestProxyUrl = rotated.switchToUrl;
          if (rotated.switchToEgress) {
            args.usedCredentials.requestEgress = rotated.switchToEgress;
            // 新地址的接入时刻未知，不能沿用旧地址的 since。
            args.usedCredentials.requestEgressSince = null;
          }
        }
        if (retried?.response && retried.response.status !== 429) return retried;
        // 目标端口也 429：按本地默认窗口冷却，避免下一条新请求又选中它。
        // 不能套 rotated.avoidPortUntil —— 那是**原端口**的整修截止时刻，挪到
        // 目标端口上很可能已经过去，等于给了一副空冷却。
        if (rotated.switchToUrl) markAsipProxyCooling(rotated.switchToUrl);
      } else if (rotated.reason === "timeout") {
        // 超时 = asip 已经在换、只是没等到回话：这次不重试（结果不确定），
        // 但那条隧道确实在换，必须让 sidecar 重建 —— 否则下一条请求继续骑着它，
        // 和主路径那处 timeout 的处理保持一致。
        invalidateEgressConnections(requestProxyUrl);
      } else if (rotated.lineChanged) {
        // asip 自己换的线：主循环读库、探测判死、定时轮换这三条路都不经过本进程，
        // 我们手里池化的连接还挂在换下来那条隧道上。不重建就会一直骑到它被重启，
        // 期间每条请求都拿旧出口的 429。
        invalidateEgressConnections(requestProxyUrl);
      }
      // upstream 的 retry-after 可能是数万秒（实测见过 34842s = 9.7 小时）。
      // 原样透传等于一次 429 就把服务锁死大半天，这才是服务不可用的直接原因。
      // 封顶 60s：宁可让调用方多试几次，也不要静默挂死。
      const retryAfterMs = Math.min(cooldown.retryAfterMs, MAX_LOCAL_COOLDOWN_MS);
      log?.warn?.(
        "EGRESS",
        `${describeEgress(egress)} cooling ${Math.ceil(retryAfterMs / 1000)}s; local 429`
      );
      return {
        response: syntheticRateLimitResponse(retryAfterMs),
        url: targetUrl,
        headers: {},
        transformedBody: args.body,
      };
    }

    const prepared = this.prepareRequestCredentials({ ...args, egressId: egress.id, egressIp: requestEgressKey });
    // 交给 execute() 做无首字节重试用：它必须在**原出口、原会话**上重放，
    // 拿 args.credentials 重新 prepare 会因缺 egressId 算出另一个会话 id。
    if (args.usedCredentials) {
      args.usedCredentials.value = prepared;
      args.usedCredentials.log = log;
      args.usedCredentials.requestStartedAt = requestStartedAt;
      // 重放要知道刚才走的是哪台 sing-box：egress 只在本函数作用域里，
      // 重放函数看不到它，必须把它带出来。
      args.usedCredentials.requestProxyUrl = egress?.proxyUrl || null;
      args.usedCredentials.requestEgress = requestEgress;
      args.usedCredentials.requestEgressSince = requestEgressSince;
    }
    // 克隆的触发条件是「这次请求有可能需要重放 body」：asip 换线后要重放一次请求。
    // transformRequest 会就地改 body（打指纹、改工具名），不先克隆就重放等于二次改指纹 → 403。
    const retryBody = asipRotationEnabled() ? cloneRequestBody(args.body) : null;

    // ── 发送基数与通用事件发射（2026-11-25 第七轮裁决）─────────────────
    // 契约：**发送次数 = EGRESS_ATTEMPT 行数**。本请求内每一次真正发往上游的
    // super.execute 都必须且只产生一条；无法证明已发出的异常走 EGRESS_SEND_ERROR
    // （独立事件，不计入基数）。n 为发送序号，0 起单调、无空洞。

    let result;
    try {
      result = await super.execute({ ...args, log, credentials: prepared, proxyOptions });
    } catch (err) {
      // 无法证明这一发已到达上游（构造/凭据/transport 初始化阶段抛也会走这里），
      // 按裁决不计入发送基数，单独事件保留可观测性后原样上抛。
      _emitG("EGRESS_SEND_ERROR", {
        phase: "first",
        n_next: ctx.seq,
        reason: egressSendErrorReason(err),
      });
      throw err;
    }
    if (!result?.response) {
      // 正常 resolve 但没有 response 对象：不算一发，但必须留事件
      // （第八轮审查阻断项：原实现直接 return，请求凭空少一条）。
      _emitG("EGRESS_SEND_ERROR", {
        phase: "first",
        n_next: ctx.seq,
        reason: "no_response",
      });
      return result;
    }
    const upstreamStatus = result.response.status;
    if (upstreamStatus === 429 && !first429At) { first429At = Date.now(); ctx.first429At = first429At; }
    // 首发 attempt 事件**延后到分类决策之后**（2026-11-25 第八轮裁决）：
    // outcome 必须描述这一发的实际处置。403 只有 abusive traffic 才换线，
    // 凭状态码提前标 retry 会出现「标了 retry 但根本没有下一发」的矛盾。
    // 只记端口号，不记 IP/URL/凭据。
    const emitFirstAttempt = (outcome, detail) => {
      const _n0 = nextSendN();
      const _now0 = Date.now();   // 单一时刻：三个时间字段必须同源
      _emitG("EGRESS_ATTEMPT", {
        n: _n0,
        phase: "first",
        first429_ms: first429At ? _now0 - first429At : null,
        first429_offset_ms: first429At ? first429At - requestStartedAt : null,
        req_ms: _now0 - requestStartedAt,
        up: upstreamStatus,
        tr: "bun",
        src: _portOf(egress?.proxyUrl || null),
        dst: null,
        gen: generationFor(egress?.proxyUrl || null),
        reason: null,
        outcome,
        stop: null,
        detail: detail || null,
      });
      ctx.lastDoneN = _n0;
    };
    if (upstreamStatus !== 429 && upstreamStatus !== 403) {
      // 不进入分类/换线链 = 这一发就是请求的结局。
      emitFirstAttempt("success", null);
      return result;
    }

    // 判据在 egressClassify.js 里（纯函数，单测覆盖）：429 一律换；403 只有
    // abusive traffic 才换。FreeTierError 是请求指纹被拒，换 IP 无效。
    // 403 才需要读正文 —— 429 不必为分类克隆一次响应体。
    let rotateReason = null;
    let classifyErr = null;
    try {
      rotateReason = classifyRotateReason(
        upstreamStatus,
        upstreamStatus === 403 ? await readResponseText(result.response) : ""
      );
    } catch (err) {
      classifyErr = err;
    }
    if (classifyErr) {
      // 分类抛错也要留下这一发的记账（否则请求会凭空少一条 attempt）。
      emitFirstAttempt("error", "classify_threw");
      throw classifyErr;
    }
    if (!rotateReason) {
      // 403 判定为「换 IP 无效」：这一发就是结局，不再有下一发。
      emitFirstAttempt("success", "no_rotate");
      return result;
    }
    emitFirstAttempt("retry", null);

    // asip sync rotate: 出口只是个指向 sing-box 的固定 proxy URL，换 IP 只能靠
    // asip 切 sing-box 选择器。切完必须丢掉复用连接，否则重试走的还是旧隧道。
    // 直连出口（含 wreq 兜底）时，切 sing-box 选择器不一定改得了这条请求的去路：
    // 主机把流量交给 sing-box（TUN）时有效，纯粹本机直出时无效。两种情况都可能，
    // 所以这里不跳过重试，只补一句说明 —— 免得日志把「重试后还是 429」说成
    // 「换了出口就好了」，让人去追一个不存在的因果。
    // 路径用 egress.kind 判（direct/proxy/relay 三态，resolveEgress 已经算好），
    // 不拿 resolveEffectiveProxyUrl 的空值去猜：它不认识 vercel relay。
    if (egress.kind === "direct") {
      log?.warn?.(
        "EGRESS",
        `${upstreamStatus} on ${describeEgress(egress)} (${rotateReason}); rotation only helps when the host routes through sing-box`
      );
    }
    // 429 记账不需要 body —— 把 rotateEgress 移到条件门外面。
    // 旧条件 `retryBody || typeof args.body === "string"` 在 body 为 object 且
    // cloneRequestBody 失败时会跳过整个 EGRESS 块，导致 429 不记账不换线
    // （实测 311 个/22h 漏拦）。记账/换线必须无条件执行；重试才需要 body。
    const firstBodyText = upstreamStatus === 429
      ? await readResponseText(result.response)
      : null;
    const rotateRetryAfterMs = upstreamStatus === 429
      ? parseRetryAfterMs(result.response.headers, firstBodyText)
      : null;

    // 记账+换线：对 429/403 无条件执行（不依赖 body），但尊重 ASIP_DISABLED。
    const asip = asipRotationEnabled() ? await rotateEgress(rotateReason, {
      signal: args?.signal,
      requestStartedAt,
      failedEgress: requestEgress,
      failedEgressSince: requestEgressSince,
      proxyUrl: egress?.proxyUrl || null,
      reqId: args?.reqId,
      retryAfterMs: rotateRetryAfterMs || 0,
    }) : { switched: false, switchedAt: 0, reason: "disabled", lineChanged: false, restartRequired: false };

    if (retryBody || typeof args.body === "string") {
      // 上游 429 的 Retry-After 必须透传给 asip 写 ban_until：默认 60s 回池
      // 与实测 11~13h 的额度封禁严重错配，标脏当天就会被重新选中。
      // readResponseText 用 response.clone()，不影响后面再读一次正文。

      // P0-3 原目标：同出口 + 换 session + 克隆原 body，复测一次（与探针同口径）。
      //   200   => 首发是单次门控误判：直接返回，不报障、不标脏、不换线。
      //   仍 429 => 确认该出口额度耗尽，落回原报障路径；报障仍以首发的
      //             requestStartedAt / retryAfterMs 为准，复测这一发不另记账。
      // 走 super.execute（BaseExecutor）绕开 executeInner 的 429 处置链，杜绝
      // 「重放 → 换线 → 重放」递归；proxyOptions 原样 = 绝不换端口（换端口就
      // 变成借道重试，测的不再是这个出口）。
      const replayBodySource = retryBody
        || (typeof args.body === "string" ? args.body : null);
      if (resessionReplayEnabled()
          && upstreamStatus === 429
          && /FreeUsageLimitError/.test(firstBodyText || "")
          && replayBodySource) {
        const replayCredentials = makeResessionCredentials(prepared);
        if (replayCredentials) {
          if (args?.signal?.aborted) {
            // 客户端已经走了，复测注定没人收结果：直接跳过，别再烧一发上游配额。
            log?.warn?.("EGRESS", "429 re-session replay skipped (caller signal aborted)");
          } else {
          log?.warn?.("EGRESS", "429 re-session replay -> same egress, fresh session");
          // replay 串行挡在 rotateEgress 之前，不能让它无限等上游：8s 硬上限，
          // 到点放弃复测，把 ROTATE_ATTEMPT_BUDGET_MS 留给换线重试。
          // 外层 signal 与定时器指向同一个内部 controller，谁先到点谁 abort。
          const replayCtrl = new AbortController();
          const onReplayOuterAbort = () => replayCtrl.abort(args.signal.reason);
          args.signal?.addEventListener?.("abort", onReplayOuterAbort, { once: true });
          let replayTimedOut = false;
          const replayTimer = setTimeout(() => {
            replayTimedOut = true;
            replayCtrl.abort();
          }, RESESSION_REPLAY_TIMEOUT_MS);
          const replayStartedAt = Date.now();
          try {
            const replayed = await super.execute({
              ...args,
              log,
              credentials: replayCredentials,
              body: cloneRequestBody(replayBodySource) || replayBodySource,
              proxyOptions,
              usedCredentials: undefined,
              signal: replayCtrl.signal,
            });
            const replayStatus = replayed?.response?.status ?? null;
            // 复测同样是真实发出的一发，必须计入基数。旧注释写「不另记账」，
            // 那会让「发送次数 = EGRESS_ATTEMPT 行数」这条契约直接失效。
            // 只有拿到 response 对象才算一发（第八轮裁决：无 response 不计入）。
            const _replayHasResp = Boolean(replayed?.response);
            if (!_replayHasResp) {
              _emitG("EGRESS_SEND_ERROR", {
                phase: "replay",
                n_next: ctx.seq,
                reason: "no_response",
              });
            }
            if (_replayHasResp) {
              const _nr = nextSendN();
              const _nowR = Date.now();
              _emitG("EGRESS_ATTEMPT", {
                n: _nr,
                phase: "replay",
                first429_ms: first429At ? _nowR - first429At : null,
                first429_offset_ms: first429At ? first429At - requestStartedAt : null,
                req_ms: _nowR - requestStartedAt,
                up: replayStatus,
                tr: "bun",
                src: _portOf(egress?.proxyUrl || null),
                dst: null,
                gen: generationFor(egress?.proxyUrl || null),
                reason: null,
                outcome: isResessionReplaySuccess(replayStatus) ? "success" : "retry",
                stop: null,
                detail: null,
              });
              ctx.lastDoneN = _nr;
            }
            if (isResessionReplaySuccess(replayStatus)) {
              log?.warn?.("EGRESS",
                `429 re-session replay -> ${replayStatus} (false positive); done`);
              return replayed;
            }
            log?.warn?.("EGRESS",
              `429 re-session replay -> ${replayStatus ?? "no response"}; continue accounting`);
          } catch (error) {
            // 三个互斥分支都要留一条 SEND_ERROR（第八轮审查：原普通异常分支
            // 只打了 warn，事件流里这次发送凭空消失）。
            if (args?.signal?.aborted) {
              _emitG("EGRESS_SEND_ERROR", {
                phase: "replay", n_next: ctx.seq, reason: "aborted",
              });
              // 外层先断了：照实说，别把客户端断开报成复测超时。
              log?.warn?.("EGRESS",
                "429 re-session replay aborted (caller gone); continue accounting");
            } else if (replayTimedOut || error?.name === "AbortError") {
              // 超时/中断：无法证明已到达上游，走非 attempt 事件。
              _emitG("EGRESS_SEND_ERROR", {
                phase: "replay",
                n_next: ctx.seq,
                reason: egressSendErrorReason(error),
              });
              // 超时按复测失败处理：落入下方报障路径，不额外记账、不 return。
              // AbortError 的裸 message（"This operation was aborted"）没有信息量。
              log?.warn?.("EGRESS",
                `429 re-session replay timeout after ${RESESSION_REPLAY_TIMEOUT_MS}ms; continue accounting`);
            } else {
              // 普通异常：受控分类，绝不写 error.message。
              _emitG("EGRESS_SEND_ERROR", {
                phase: "replay",
                n_next: ctx.seq,
                reason: egressSendErrorReason(error),
              });
              log?.warn?.("EGRESS",
                `429 re-session replay failed: ${error?.message ?? String(error)}`);
            }
          } finally {
            clearTimeout(replayTimer);
            args?.signal?.removeEventListener?.("abort", onReplayOuterAbort);
            const replayElapsedMs = Date.now() - replayStartedAt;
            if (replayElapsedMs > 3000) {
              log?.warn?.("EGRESS",
                `429 re-session replay took ${replayElapsedMs}ms (> 3000ms); watch rotate budget`);
            }
          }
          }
        } else {
          // 凭据不可复测，跳过复测直接走报障；区分原因便于排查复测为何没发生。
          const skipReason = nativeSession(prepared?.rawHeaders)
            ? "native session"
            : (!prepared?.[SESSION_FIELD] ? "missing session" : "session reroll collided x5");
          log?.warn?.("EGRESS", `429 re-session replay skipped (${skipReason}); credentials not retestable`);
        }
      }

      // asip 已在条件门外面无条件调用（记账+换线），这里直接复用结果。
      // already_retired：asip 没换线，但这条 429 追的地址在请求发出之后已经被
      // 换掉了 —— 手里这条连接还挂在它上面，重连一次就够，不必再烧一条新线。
      // line_ok 与 already_retired 同理：asip 明确说这条线还能用（实测 OK），
      // 没换线。按 asip 结论重连一次，在同一出口上重试即可。
      // restartRequired 一票否决：无可用闸口时不重试，由自重启接管。
      // lineUnknown 时 switchedAt 可能是旧线路的历史时间；只有显式目标
      // （端口/节点/出口）才能证明这次重试会离开原线路。
      const hasExplicitSwitchTarget = hasDistinctSwitchTarget(asip);
      const hasFreshSwitchEvidence = !asip.lineUnknown
        && asip.reason !== "no_healthy_slot"
        && asip.reason !== "line_ok"
        && (asip.switchedAt >= requestStartedAt - ROTATE_CLOCK_SLACK_MS
            || asip.reason === "already_retired");
      if (!asip.restartRequired
          && (hasFreshSwitchEvidence || hasExplicitSwitchTarget)) {
        // 换线阶段独立预算起点：只看「实际开始换线之后」的时间。
        // 首发上游等待与 re-session replay 都在 first429At 之后、这里之前，
        // 旧实现用 requestStartedAt 起算，会把它们算进 25s，导致首轮即
        // budget spent（近30min 116 次，有 OK 节点也没换过去）。
        // 本请求只进入一次换线阶段，所以这里初始化一次即可，不在循环内重置
        // ——避免多次重置把总时长无限延长。
        const rotateStartedAt = Date.now();
        let attempt = asip;
        let attemptProxyUrl = egress?.proxyUrl || null;
        let attemptEgress = requestEgress;
        let attemptResult = null;
        let attemptNo = 0;
        // 预算超支允许最后一发（手里有 canContinue 通过的新槽，牺牲不如多试）。
        let budgetOverrun = false;
        // 上一发是什么时候打出去的。asip 的 switchedAt 只有晚于它才算「这一发
        // 途中换过线」，否则拿旧结论把同一出口再打一遍。
        let lastAttemptStartedAt = requestStartedAt;
        // 本条请求打过的出口地址。asip 选槽只看「哪台闸健康」，不看「这个地址
        // 刚才是不是已经在本条请求上撞过」—— 六条线共用一个 /64 池，换一台闸
        // 完全可能落回同一个 /128，那种重试是白打（实测 waxdk3ude 就是这样）。
        const triedEgress = new Set();
        // 第七闸口的「出口」是池节点 tag，没有 /128 地址。单独记一份，
        // 作用等价于 triedEgress：同一节点反复重放必然还是同一个 429。
        const triedPoolNodes = new Set();
        let attemptNode = null;
        // ── P0-2 结构化 attempt 事件（2026-11-25 审查裁定）─────────────────
        // 每发实际上游尝试恰好一条；只记端口号与受控枚举，绝不记 IP / URL / 凭据。
        // 日志自身出错不能影响请求：emitAttempt 内全包 try/catch。
        const emitAttempt = (evt) => {
          try {
            // log 是 Object.create(原 logger) 出来的，info 走原型链；info 缺失时
            // 退回 warn，绝不静默丢事件（审查要求）。
            const fn = log && (log.info || log.warn);
            if (fn) fn.call(log, "EGRESS_ATTEMPT", JSON.stringify({ event: "EGRESS_ATTEMPT", version: 1, ...evt }));
          } catch { /* 日志不得抛 */ }
        };
        // 本发的记账槽：拿到上游结果后填 status，收场时按实际分支填 outcome/stop。
        let evt = null;
        // stop 只允许审查批准的 5 个值；更细的终止原因放 detail，
        // 避免日志契约被各分支各自扩写（2026-11-25 第四轮裁决）。
        const STOP_OF = {
          budget_spent: "budget_spent",
          attempt_cap: "attempt_cap",
          pool_attempt_cap: "attempt_cap",
          no_fresh_node: "no_fresh_node",
          caller_aborted: "caller_aborted",
          rotate_timeout: "rotate_timeout",
          rotate_no_reply: "rotate_timeout",
          restart_required: "rotate_timeout",
          no_further_line: "rotate_timeout",
          thrown: null,
          read_failed: null,
          asip_threw: null,
        };
        // 请求级终止原因。**决策与发事件分离**：终止决定可能发生在第七闸口
        // 兜底之前，而兜底还会再发一发；终止事件必须是本次请求的最后一条，
        // 所以这里只记原因，统一在链尾 emitTerminal()（2026-11-25 第七轮裁决）。
        let pendingStop = null;
        let terminalEmitted = false;
        // 有一发已经拿到非 429/403 的结论时，请求算成功结束：链尾不能再补
        // attempt_cap（否则成功请求会拿到一条「次数封顶」的终止事件）。
        let requestSucceeded = false;
        // outcome 描述「这一发结束时控制流的处置」，不是整个请求的最终结果：
        // 首发 429 即使整请求最终失败，这一发仍是 retry。
        // 时间字段一律在真正 flush 的这一刻算，保证同一条事件内口径一致
        // （2026-11-25 第五轮裁决：建 evt 时算 req_ms 会漏掉 asip 耗时）。
        const flushAttempt = (outcome, detail = null) => {
          if (!evt) return;
          const now = Date.now();
          const doneN = evt.n;
          emitAttempt({
            ...evt,
            first429_ms: first429At ? now - first429At : null,
            first429_offset_ms: first429At ? first429At - requestStartedAt : null,
            req_ms: now - requestStartedAt,
            outcome,
            stop: detail ? (STOP_OF[detail] ?? null) : null,
            detail,
          });
          evt = null;
          // 只有真正记过账的一发才配成为 after_n。
          ctx.lastDoneN = doneN;
          // 终止原因只认第一个：后面的 attempt_cap 不能覆盖更具体的结论。
          if (detail && !pendingStop) pendingStop = detail;
          if (outcome === "success") requestSucceeded = true;
        };
        const emitTerminal = (detail) => {
          if (terminalEmitted || ctx.stopReason) return;
          terminalEmitted = true;
          emitStopOnce(detail, detail ? (STOP_OF[detail] ?? null) : null);
        };
        // 首发已经打过了，这里只补换线重试的那几发。
        while (attemptNo < MAX_ROTATE_ATTEMPTS - 1) {
          if (attemptNo > 0 && Date.now() - rotateStartedAt > ROTATE_ATTEMPT_BUDGET_MS) {
            // 预算超支只是「别慢慢磨」的信号，不是「手里这条新出口也别打」：
            // 2026-11-15 13:17 whdtocshq 手里攥着 asip 刚给、还没打过的 :7896
            // （SIN-138），却因为 budgetOverrun 已用掉而直接 give-up，客户端吃
            // 429 —— 同一秒别的请求在 :7893/:7896 上都是通的（可用闸口存在）。
            // 只要手里是没打过的新出口就打完这一发；同址/无新线才收手。
            // 总量仍由 MAX_ROTATE_ATTEMPTS 封顶，不是无限重试。
            const freshInHand = Boolean(attempt?.switchToUrl && attempt.switchToUrl !== attemptProxyUrl)
              || Boolean(attempt?.switchToNode && !triedPoolNodes.has(attempt.switchToNode))
              || Boolean(attempt?.switchToEgress && !triedEgress.has(attempt.switchToEgress));
            if (budgetOverrun && !freshInHand) {
              log?.warn?.("EGRESS", `rotate budget spent after ${attemptNo} attempt(s); giving up`);
              // 上一发已在循环末尾按 retry flush（evt 为空）。终止事件留到链尾 ——
              // 第七闸口兜底还可能再发一发，先发终止事件会让顺序自相矛盾。
              if (evt) flushAttempt("stopped", "budget_spent");
              if (!pendingStop) pendingStop = "budget_spent";
              break;
            }
            if (!budgetOverrun) {
              budgetOverrun = true;
              log?.warn?.("EGRESS", `rotate budget spent after ${attemptNo} attempt(s); last resort on pending slot`);
            } else {
              log?.warn?.("EGRESS", `rotate budget spent after ${attemptNo} attempt(s); untried egress in hand, one more attempt`);
            }
          }
          attemptNo += 1;
          const targetProxyUrl = attempt.switchToUrl || null;
          // 池闸原地换节点：端口不变、没有 IP 地址，但 asip 给了新节点名
          // 和换节点时刻（switched_at）。节点名本身就是「出口已变」的证据，
          // 也用来挡住同一节点被反复重放。
          const targetNode = attempt.switchToNode || null;
          // 切到池闸时回包的 active_egress 是**原端口**那条 WARP 线的 /128，
          // 不是目标端口的出口。旧实现在 switch_to_egress 为空时回退到它，
          // 于是「targetEgress === attemptEgress」成立 → repeatsEgress →
          // refused（线上实测 30min 内 83 次）。池闸的出口身份只有节点名，
          // 绝不能让旧 IP 顶替；常规闸口的 switch_to_egress 仍是真地址。
          // 跨端口重试时 daemon 回包的 active_egress 是**原端口**那条线的地址，
          // 不是目标端口的出口（与池闸同一个陷阱）。旧实现无条件回退到它，
          // 于是 targetEgress === attemptEgress 成立 -> repeatsEgress -> 白拒
          // 一发，5 发只打 2 发就 break（2026-11-15 03:55 wgtsasri7 实测：
          // switch_to_url=:7892 却拿 :7894 的 IP 判「原地打转」）。active_egress
          // 只在同端口（原地换线）时才有资格代表目标出口。
          const samePort = !targetProxyUrl || targetProxyUrl === attemptProxyUrl;
          const targetEgress = targetNode
            ? null
            : (attempt.switchToEgress || (samePort ? attempt.activeEgress : null) || null);
          const repeatsPoolNode = Boolean(targetNode)
            && (targetNode === attemptNode || triedPoolNodes.has(targetNode));
          const nodeMoved = Boolean(targetNode) && !repeatsPoolNode;
          // asip 证明过「这条请求发出之后线被换过」：同端口重连拿到的就是新地址，
          // 这时即便它没报地址也有意义（coalesced 走这条）。already_retired 本身
          // 就是这个结论 —— 它只在 exit ledger 里这条地址的退役时刻晚于请求发出时
          // 才回，switchedAt 反而是更早的时刻，不能拿来否决。
          // 唯一例外（客户端 veto）：daemon 回包自带 active_egress（当前出口），
          // 与本发失败地址相同就说明地址仍是活的当前出口（IP 回收/台账旧记录，
          // daemon 侧同款 veto 见 _rotate_slot_once）—— 重连必然还是它，
          // 不算 lineMoved，让下面的 repeatsEgress/samePort 判据拒绝这发白打。
          const egressStillCurrent = Boolean(attempt.activeEgress)
            && attempt.activeEgress === (attempt.switchToEgress || attemptEgress || null);
          const lineMoved = !attempt.lineUnknown
            && attempt.reason !== "no_healthy_slot"
            && attempt.reason !== "line_ok"
            && ((attempt.reason === "already_retired" && !egressStillCurrent)
                || Number(attempt.switchedAt || 0) >= lastAttemptStartedAt - ROTATE_CLOCK_SLACK_MS);
          // 原地打转：换回来的地址这一发已经打过（六条线共用一个 /64 池，换一台
          // 闸完全可能落回同一个 /128），或者既没换端口、也没有新线可证明。
          // 再打一发必然是同一个 429，只多烧一次配额和几秒。
          const repeatsEgress = Boolean(targetEgress)
            && (targetEgress === attemptEgress || triedEgress.has(targetEgress));
          if (repeatsEgress || repeatsPoolNode
              || (samePort && !targetEgress && !nodeMoved && !lineMoved)) {
            log?.warn?.(
              "EGRESS",
              `retry ${attemptNo}/${MAX_ROTATE_ATTEMPTS - 1} refused: no new egress `
              + `(${targetProxyUrl || attemptProxyUrl} / ${targetEgress || attemptEgress || "unknown"}`
              + ` node=${targetNode || "-"}, reason ${attempt.reason})`,
            );
            flushAttempt("stopped", "no_fresh_node");
            break;
          }
          if (targetEgress) triedEgress.add(targetEgress);
          if (targetNode) triedPoolNodes.add(targetNode);
          attemptNode = targetNode || attemptNode;
          // 每一发都要清连接池并 bump：sidecar 的 session key 是 proxy|generation，
          // 只清 undici dispatcher 不影响 Bun 那边池化的 socket（上一发刚回 429，
          // socket 还在池里）。最后一发清完即便不重发也无副作用。
          invalidateEgressConnections(attemptProxyUrl, targetProxyUrl);
          log?.warn?.(
            "EGRESS",
            `asip rotated egress (${attempt.reason}) -> retry ${attemptNo}/${MAX_ROTATE_ATTEMPTS - 1} on fresh connection`,
          );
          const attemptStartedAt = Date.now();
          lastAttemptStartedAt = attemptStartedAt;
          // 这一发的发出时刻/出口同步进 holder：transport stall 后的重放记账
          // 与 borrowed 判据都从 usedCredentials 取值，沿用 executeInner 开头
          // 的原始时刻会把重试误判成「迟到报障」（switched_at > 原始时刻恒真，
          // daemon 据此回 already_retired 不换线，2026-11-14 04:58 wfgkef17a
          // 实测三连撞同死 IP 白烧 34s）。
          if (args.usedCredentials) {
            args.usedCredentials.requestStartedAt = attemptStartedAt;
            args.usedCredentials.requestEgress = targetEgress || attemptEgress || null;
          }
          // 换线重试必须用目标出口自己的会话池：沿用首发 prepared 会把旧 IP 的
          // session 带到新出口上，正是上游「每出口 distinct session」闸要拒的形态。
          const attemptEgressId = targetProxyUrl || egress?.id || "";
          const attemptEgressKey = targetEgress || targetNode || "";
          const attemptCredentials = this.prepareRequestCredentials({
            ...args,
            egressId: attemptEgressId,
            egressIp: attemptEgressKey,
            sessionRotate: true,
          });
          if (args.usedCredentials) args.usedCredentials.value = attemptCredentials;
          let current;
          try {
            current = await super.execute({
              ...args,
              log,
              credentials: attemptCredentials,
              proxyOptions: targetProxyUrl
                ? { ...proxyOptions, url: targetProxyUrl, enabled: true }
                : proxyOptions,
              // 每一发都要从快照重新克隆：transformRequest 会就地改 body（打指纹、
              // 改工具名），把同一个对象交给第二发等于二次打指纹 → 403。
              ...(retryBody ? { body: cloneRequestBody(retryBody) || retryBody } : {}),
            });
          } catch (err) {
            // 无法证明这一发已到达上游（裁决 P4）：不计入发送基数，单独事件后原样抛出，
            // 不改变控制流。ctx.seq 不推进，保证 n 无空洞。
            _emitG("EGRESS_SEND_ERROR", {
              phase: "rotate",
              n_next: ctx.seq,
              reason: egressSendErrorReason(err),
            });
            throw err;
          }
          if (current) attemptResult = current;
          // 正常 resolve 但没有 response 对象：不算一发（第八轮裁决）。
          if (!current?.response) {
            _emitG("EGRESS_SEND_ERROR", {
              phase: "rotate",
              n_next: ctx.seq,
              reason: "no_response",
            });
            evt = null;
          }
          // 开始记录这一发（outcome/stop 在收场时填，保证恰好一条）。
          evt = current?.response ? {
            req: args?.reqId || null,
            n: nextSendN(),
            first429_ms: first429At ? Date.now() - first429At : null,
            first429_offset_ms: first429At ? first429At - requestStartedAt : null,
            req_ms: Date.now() - requestStartedAt,
            phase: "rotate",
            up: current?.response?.status ?? null,
            tr: "bun",
            src: _portOf(attemptProxyUrl),
            dst: _portOf(targetProxyUrl),
            gen: generationFor(attemptProxyUrl),
            // 目标 generation 只在目标端口确定后才有意义；未确定时留 null，
            // 绝不拿源 generation 冒充。
            gen_dst: targetProxyUrl ? generationFor(targetProxyUrl) : null,
          } : null;
          if (args.usedCredentials) {
            // 目标端口失败后若触发外层 transport 重放，context 必须指向 B 而不是 A。
            if (targetProxyUrl) args.usedCredentials.requestProxyUrl = targetProxyUrl;
            // 同端口换线（targetEgress 非空）也要更新；否则重放会把旧 IP 当
            // failedEgress 交给 asip，误判 already_retired。新地址的接入时刻未知，
            // since 必须置空，不能沿用旧地址的。
            const nextEgress = targetEgress || attempt.switchToEgress || null;
            if (nextEgress) {
              args.usedCredentials.requestEgress = nextEgress;
              args.usedCredentials.requestEgressSince = null;
            }
          }
          if (current?.response
              && current.response.status !== 429
              && !(upstreamStatus === 403 && current.response.status === 403)) {
            flushAttempt("success");
            return current;
          }
          if (current?.response?.status !== 429) {
            flushAttempt("success");
            break;
          }
          // 客户端已断开：不再烧上游，记 caller_aborted 后收场（不新增取消机制）。
          if (args?.signal?.aborted) {
            flushAttempt("stopped", "caller_aborted");
            break;
          }
          // 这一发仍 429：先让这个端口进短冷却，再把地址标脏、顺手要下一条线。
          // 记账与换线是同一次 /rotate：asip 收到 rate429 会 mark blocked 并挑新槽，
          // 旧实现把返回值丢掉，于是「记了账但不再打」，第二发永远不存在。
          const accountingProxyUrl = targetProxyUrl || attemptProxyUrl;
          // 三发循环的跨端口重试已通过 prepareRequestCredentials + sessionRotate
          // 重建凭据（egressId/egressIp 指向新端口），body/session 属于当前端口
          // 而非原线 —— 不是 D14 定义的「借道」。旧判据拿 requestProxyUrl
          // （executeInner 开头的原始端口，循环内从不更新）比较，跨端口重试
          // 恒判 true → daemon 走 borrowed_skip 不标脏不换线，被限 IP 不进
          // 24h 台账、后续请求反复撞墙（2026-11-14 实测 36/57 ERROR 429
          // 全是 borrowed_skip）。三发循环自身的记账一律按本闸失败处理。
          const borrowed = false;
          if (targetProxyUrl) markAsipProxyCooling(targetProxyUrl);
          let next = null;
          if (accountingProxyUrl) {
            try {
              let attemptRetryAfterMs;
              try {
                attemptRetryAfterMs = parseRetryAfterMs(
                  current.response.headers,
                  await readResponseText(current.response),
                );
              } catch (readErr) {
                // 已拿到上游响应，读正文失败也要留下这一发的账，再原样抛。
                if (evt) flushAttempt("error", "read_failed");
                throw readErr;
              }
              // asip_ms 只量这一次 /rotate 的实际耗时；异常路径也要记（finally）。
              const _asipT0 = performance.now();
              try {
                next = await rotateEgress("rate429", {
                  signal: args?.signal,
                  requestStartedAt: attemptStartedAt,
                  failedEgress: attempt.switchToEgress || attemptEgress || null,
                  proxyUrl: accountingProxyUrl,
                  reqId: args?.reqId,
                  retryAfterMs: attemptRetryAfterMs || 0,
                  borrowed,
                });
              } catch (asipErr) {
                // asip 调用抛错：这一发已有上游结果，先记账再原样抛。
                if (evt) { evt.asip_ms = Math.round(performance.now() - _asipT0); flushAttempt("error", "asip_threw"); }
                throw asipErr;
              } finally {
                if (evt) evt.asip_ms = Math.round(performance.now() - _asipT0);
              }
              if (evt) evt.reason = next?.reason ?? null;
              log?.warn?.(
                "EGRESS",
                `retry ${attemptNo}/${MAX_ROTATE_ATTEMPTS - 1} 429 -> accounted on ${accountingProxyUrl} (${next?.reason ?? "no-reply"})`,
              );
            } catch (error) {
              log?.warn?.("EGRESS", `attempt ${attemptNo} 429 accounting failed: ${error?.message ?? String(error)}`);
            }
          }
          attemptProxyUrl = accountingProxyUrl;
          attemptEgress = attempt.switchToEgress || attemptEgress || null;
          if (!next || next.restartRequired) {
            flushAttempt("stopped", next?.restartRequired ? "restart_required" : "rotate_no_reply");
            break;
          }
          // 闸口（池节点）链：D14 成本上限改成 2 发封顶（triedPoolNodes 计数），
          // 「手里有没试过的新出口就打完这一发」与 budgetOverrun 同口径。
          // 旧「1-attempt budget」无条件收手：2026-11-15 21:12 whutr1uza/whuu4edze
          // 手里攥着 daemon 刚给的新池节点仍被放弃，客户端吃 429 —— 违反零 429
          // 目标（有闸可用不许牺牲请求）。D14 的浪费面（同节点重放）由
          // freshNodeInHand 挡掉，总量仍由 MAX_ROTATE_ATTEMPTS 封顶。
          if (targetNode || attemptNode) {
            const freshNodeInHand = Boolean(next.switchToNode && !triedPoolNodes.has(next.switchToNode))
              || Boolean(next.switchToEgress && !triedEgress.has(next.switchToEgress))
              || Boolean(next.switchToUrl && next.switchToUrl !== attemptProxyUrl);
            if (triedPoolNodes.size >= 2 || !freshNodeInHand) {
              log?.warn?.(
                "EGRESS",
                `retry ${attemptNo}/${MAX_ROTATE_ATTEMPTS - 1} gate hop -> ${triedPoolNodes.size >= 2 ? "pool 2-attempt cap" : "no fresh node"}; stop here`,
              );
              flushAttempt("stopped", triedPoolNodes.size >= 2 ? "pool_attempt_cap" : "no_fresh_node");
              break;
            }
            log?.warn?.(
              "EGRESS",
              `retry ${attemptNo}/${MAX_ROTATE_ATTEMPTS - 1} gate hop -> fresh ${next.switchToNode || next.switchToEgress || next.switchToUrl}; continue (zero-429)`,
            );
          }
          const canContinue = Boolean(next.switchToUrl
              && (!attemptProxyUrl || next.switchToUrl !== attemptProxyUrl))
            || Boolean(next.switchToNode && next.switchToNode !== attemptNode)
            || Boolean(next.switchToEgress
                && next.switchToEgress !== attemptEgress
                && !triedEgress.has(next.switchToEgress))
            || (!next.lineUnknown
                && next.reason !== "no_healthy_slot"
                && next.reason !== "line_ok"
                && (next.switchedAt >= attemptStartedAt
                    || next.reason === "already_retired"));
          if (!canContinue) {
            log?.warn?.("EGRESS", `retry ${attemptNo}/${MAX_ROTATE_ATTEMPTS - 1} 429 -> no further line (${next.reason}); giving up`);
            flushAttempt("stopped", next.reason === "timeout" ? "rotate_timeout" : "no_further_line");
            break;
          }
          if (evt) evt.reason = next.reason || null;
          flushAttempt("retry");
          attempt = next;
        }
        // while 自然退出 = 次数上限。终止事件延后到第七闸口之后统一发，
        // 否则会出现「已宣布终止，却又发出一发」的顺序矛盾（第七轮裁决 P5）。
        if (!pendingStop && !requestSucceeded) pendingStop = "attempt_cap";
        // 第七闸口兜底（2026-11-14 用户："第七闸口轮换池已就绪…可以用来兜底"）：
        // 常规换线环 give-up（预算耗尽/同址拒绝/无新线）后，若仍 429 且还没
        // 试过池闸节点，再要一次线。daemon 常规候选为空时自动落第七闸口
        // （kind=proxy, :7897, switch_to_node）。拿到就打最后一发，拿不到
        // 或仍 429 才按原样牺牲。D14 池闸 1-attempt budget——这里就是那 1 次。
        // 触发条件：upstreamStatus === 429 且池闸（triedPoolNodes）还没试过。
        //   budget 耗尽 + 所有常规槽都试过失败 -> 池闸是最后兜底（2026-11-14
        //   用户："第七闸口轮换池已就绪…可以用来兜底"）。
        //   triedPoolNodes.size === 0 防止重复打池闸（D14 1-attempt budget）。
        //   不看 attempt.reason：already_retired（出口卡死在被烧地址、egressStillCurrent
        //   veto 拒绝同址重试）正是兜底最该出场的场景（2026-11-15 复盘改动点①，契约测试锁定）。
        if (upstreamStatus === 429
            && triedPoolNodes.size === 0 && asipRotationEnabled()) {
          try {
            const fbPrev = attemptResult || result;
            const fbRetryAfterMs = parseRetryAfterMs(
              fbPrev?.response?.headers,
              fbPrev?.response ? await readResponseText(fbPrev.response) : "",
            );
            const fbNext = await rotateEgress("rate429", {
              signal: args?.signal,
              requestStartedAt: Date.now(),
              failedEgress: attemptEgress || null,
              proxyUrl: attemptProxyUrl || null,
              reqId: args?.reqId,
              retryAfterMs: fbRetryAfterMs || 0,
              borrowed: false,
            });
            const fbNode = fbNext?.switchToNode || null;
            const fbUrl = fbNext?.switchToUrl || null;
            const fbEgress = fbNode ? null : (fbNext?.switchToEgress || fbNext?.activeEgress || null);
            const fbUsable = fbNext && !fbNext.restartRequired
              && (fbNode || fbUrl || fbEgress);
            // 兜底目标必须真正没试过：换闸（URL 不同）不算——六线共用 /64，
            // 同一出口 IP 换闸重打必然是同一个 429（in-place guard 同口径）。
            const fbEgressBurned = Boolean(fbEgress)
              && (triedEgress.has(fbEgress) || fbEgress === attemptEgress);
            const fbNotTried = (fbNode && !triedPoolNodes.has(fbNode))
              || (fbEgress && !fbEgressBurned)
              || (fbUrl && fbUrl !== attemptProxyUrl && !fbEgressBurned);
            if (fbUsable && fbNotTried) {
              log?.warn?.("EGRESS",
                `give-up -> 7th-gate fallback (${fbNode || fbUrl || fbEgress}); last attempt`);
              invalidateEgressConnections(attemptProxyUrl, fbUrl || null);
              const fbEgressKey = fbEgress || fbNode || "";
              const fbCredentials = this.prepareRequestCredentials({
                ...args,
                egressId: fbUrl || attemptProxyUrl || egress?.id || "",
                egressIp: fbEgressKey,
                sessionRotate: true,
              });
              let fbResult = null;
              let fbSent = false;
              try {
                fbResult = await super.execute({
                  ...args,
                  log,
                  credentials: fbCredentials,
                  proxyOptions: fbUrl
                    ? { ...proxyOptions, url: fbUrl, enabled: true }
                    : proxyOptions,
                  ...(retryBody ? { body: cloneRequestBody(retryBody) || retryBody } : {}),
                });
                fbSent = Boolean(fbResult?.response);
              } catch (fbSendErr) {
                _emitG("EGRESS_SEND_ERROR", {
                  phase: "7th_gate",
                  n_next: ctx.seq,
                  reason: egressSendErrorReason(fbSendErr),
                });
                throw fbSendErr;
              }
              // 第七闸口这一发同样要记账：它在旧实现里完全隐身，
              // 导致「终止事件之后还有一发上游请求」无法从事件流看出来。
              const fbOk = Boolean(fbResult?.response)
                && fbResult.response.status !== 429
                && !(upstreamStatus === 403 && fbResult.response.status === 403);
              if (!fbResult?.response) {
                // 正常 resolve 但没拿到响应对象：不计入基数。
                _emitG("EGRESS_SEND_ERROR", {
                  phase: "7th_gate",
                  n_next: ctx.seq,
                  reason: "no_response",
                });
              }
              if (fbResult?.response) {
                const _nf = nextSendN();
                const _nowF = Date.now();
                _emitG("EGRESS_ATTEMPT", {
                  n: _nf,
                  phase: "7th_gate",
                  first429_ms: first429At ? _nowF - first429At : null,
                  first429_offset_ms: first429At ? first429At - requestStartedAt : null,
                  req_ms: _nowF - requestStartedAt,
                  up: fbResult?.response?.status ?? null,
                  tr: "bun",
                  src: _portOf(attemptProxyUrl),
                  dst: _portOf(fbUrl),
                  gen: generationFor(attemptProxyUrl),
                  gen_dst: fbUrl ? generationFor(fbUrl) : null,
                  reason: null,
                  outcome: fbOk ? "success" : "retry",
                  stop: null,
                  detail: null,
                });
                ctx.lastDoneN = _nf;
              }
              if (fbOk) {
                attemptResult = fbResult;
                // 兜底成功 = 请求没有终止，撤销先前记录的终止原因。
                pendingStop = null;
              }
            }
          } catch (fbErr) {
            log?.warn?.("EGRESS", `7th-gate fallback failed: ${fbErr?.message ?? String(fbErr)}`);
          }
        }
        // 链尾：本次请求再也不会发出任何上游请求了，此刻才允许发终止事件。
        // 兜底成功时 pendingStop 已被撤销，这里不再发。
        if (pendingStop) emitTerminal(pendingStop);
        result = attemptResult ?? result;
      } else {
        // 换线被拒（合并 / 节流 / 超时 / 不可用）时不重试：重试会打到同一条被烧的隧道上。
        // 但「为什么没换」必须留在生产日志里 —— 之前写 debug，而服务 LEVEL=INFO，
        // 274 次 429 的换线结论全都不存在（审查发现）。改成按 reason 60s 限流的 WARN。
        // 这是 60s 聚合行，覆盖多个请求，不能贴某一条的 req=（会误导归属）。
        logDecline(args?.log, asip.reason);
        // 超时是「asip 已经在换、只是没等它回话」：那条隧道确实要换了，bump 一次，
        // 免得下一条请求继续骑着它（审查发现）。
        // 同样要 bump 的还有「asip 说这次没换，但出口线和上次不一样」——
        // 合并/节流只说明这一次调用没换线，不代表线没被别处换过（主循环、探测判死）。
        if (asip.reason === "timeout" || asip.lineChanged) {
          // sidecar 的 session 和 undici 的 keep-alive 池都得丢，否则下一条请求
          // 还拴在旧隧道上（和上面早退分支保持一致）。
          invalidateEgressConnections(requestProxyUrl);
          // bump 本身不打日志，而这条路径正是「没人通知我们、我们自己发现的」——
          // 不留一行就分不清它是真没触发还是触发了但看不见。按 reason 限流复用
          // 同一个聚合器，避免 429 风暴里刷屏。
          logDecline(args?.log, asip.lineChanged ? "line-moved" : "timeout-rebuild");
        }
      }
    }
    const bodyText = await readResponseText(result.response);
    const retryAfterMs = parseRetryAfterMs(result.response.headers, bodyText);
    const ipScoped = /FreeUsageLimitError/.test(bodyText);
    const rotated = ipScoped ? false : rotateSession(prepared, egress.id);

    if (egress.kind === "direct" && !egress.confirmed) {
      try {
        const probed = await resolveEgress({ targetUrl, proxyOptions, forceProbe: true, fresh: true });
        if (probed.confirmed) egress = probed;
      } catch (error) {
        log?.debug?.("EGRESS", `direct probe failed, fail-open: ${error.message}`);
      }
    }

    // 只有在直连出口上换会话重试才有意义：proxy 出口的 IP 由 asip 在固定 URL 底下换，
    // 这里能做过的已经做过了，再打一次必然还是同一个结果。
    const retrySameEgress = rotated && egress.kind === "direct";
    if (!retrySameEgress) {
      // 这里不再有任何上游发送，请求就地收场。
      emitStopOnce(upstreamStatus === 403 ? "no_retry_403" : "no_same_egress_retry");
      // 不重试才标冷却。反过来在同一个出口上重试、又把它标成冷却，两者互相矛盾。
      const cooling = markEgressCooling(egress, retryAfterMs);
      if (cooling) {
        log?.warn?.(
          "EGRESS",
          `${describeEgress(egress)} cooling ${Math.ceil(cooling.retryAfterMs / 1000)}s (429, retry-after ${result.response.headers?.get?.("retry-after") ?? "none"})`
        );
      }
      return result;
    }

    const retryEgress = egress;
    const retryProxyOptions = proxyOptions;
    const retryCredentials = this.prepareRequestCredentials({
      ...args,
      body: retryBody || args.body,
      egressId: retryEgress.id,
      egressIp: retryEgress.ip
        || (retryEgress.kind === "proxy" ? (requestLine.tag || "") : ""),
      sessionRotate: true,
    });

    log?.warn?.(
      "EGRESS",
      `${upstreamStatus} on ${describeEgress(egress)} → retry once on ${describeEgress(retryEgress)}`
    );

    let retryResult = null;
    try {
      retryResult = await super.execute({
        ...args,
        log,
        body: retryBody || args.body,
        credentials: retryCredentials,
        proxyOptions: retryProxyOptions,
      });
    } catch (err) {
      _emitG("EGRESS_SEND_ERROR", {
        phase: "same_egress_retry",
        n_next: ctx.seq,
        reason: egressSendErrorReason(err),
      });
      throw err;
    }
    // 同出口换 session 重试：也是真实发出的一发，必须计入基数。
    if (retryResult?.response) {
      const _ns = nextSendN();
      const _nowS = Date.now();
      _emitG("EGRESS_ATTEMPT", {
        n: _ns,
        phase: "same_egress_retry",
        first429_ms: first429At ? _nowS - first429At : null,
        first429_offset_ms: first429At ? first429At - requestStartedAt : null,
        req_ms: _nowS - requestStartedAt,
        up: retryResult.response.status,
        tr: "bun",
        src: _portOf(egress?.proxyUrl || null),
        dst: null,
        gen: generationFor(egress?.proxyUrl || null),
        reason: null,
        outcome: retryResult.response.status === 429 ? "retry" : "success",
        stop: null,
        detail: null,
      });
      ctx.lastDoneN = _ns;
    } else {
      _emitG("EGRESS_SEND_ERROR", { phase: "same_egress_retry", n_next: ctx.seq, reason: "no_response" });
    }

    if (retryResult?.response?.status === 429) {
      const retryText = await readResponseText(retryResult.response);
      markEgressCooling(retryEgress, parseRetryAfterMs(retryResult.response.headers, retryText));
      // 同出口重试仍 429：这是本次请求的最后一发，此时才允许发终止事件。
      emitStopOnce("same_egress_still_429");
    }
    return retryResult;
  }

  // In-process retries of a synthetic transport failure only burn time; the
  // caller (combo/ASIP) owns egress rotation.
  async computeRetryDelay(response) {
    if (response.status !== 503) return null;
    if (response.headers.get("x-transport-error-type") === "synthetic") return false;
    const text = await readResponsePrefixText(response.clone());
    return /UpstreamTransportError/.test(text) ? false : null;
  }

  /** 兜底出口：把 wreq 的 ClientHello 递给 proxyAwareFetch 的 directFetch。 */
  async fetchViaTlsFallback(url, options, proxyOptions = null, log = null) {
    // 这条车道只有流式（transformRequest 无条件把 body.stream 置 true），而 wreq 的
    // timeout 是整请求超时、到点会把流拦腰 abort —— 所以这条兜底不设 timeout，
    // 终止只靠调用方的 signal（客户端断开）。
    //
    const tlsDirectFetch = (target, init) =>
      opencodeTlsFetch(
        target,
        { method: init.method, headers: init.headers, body: init.body },
        { signal: init.signal, timeoutMs: null },
      );
    try {
      return await proxyAwareFetch(url, { ...options, directFetch: tlsDirectFetch }, proxyOptions);
    } catch (error) {
      // 客户端自己断了要原样往上抛：base.execute 靠 AbortError 区分取消和连接
      // 超时，吞成 503 会让下游带着已 abort 的 signal 再打一次上游。
      if (error?.name === "AbortError") throw error;
      // 其余（wreq 不可用 / 真传输失败）回可重试的 503 synthetic，和 sidecar 路径
      // 同一个契约：fetchUpstream 永远回 Response，不抛给 base.execute。
      warnTransport(log, `TLS fallback failed (${error?.message || error}); answering a retryable 503`);
      return syntheticTransportError(`OpenCode free lane: TLS fallback failed (${error?.message || error}).`);
    }
  }

  async fetchUpstream(url, options, proxyOptions = null, log = null) {
    const response = await fetchViaTransport(url, options, proxyOptions, log);
    if (response) return response;
    if (OPENCODE_TRANSPORT_CONFIG.mode === "off") {
      // off 只是「不要 sidecar」，不等于「不要 TLS 兜底」：两个开关各管一件事。
      // 少了这一层，设置 off 的人会以为只是绕开 sidecar，实际 free lane 直接回到
      // undici 的假 429，而 OPENCODE_TLS_FALLBACK=on 看起来毫无作用。
      const offConfiguredProxy = resolveEffectiveProxyUrl(url, proxyOptions).url;
      if (!offConfiguredProxy && TLS_FALLBACK_ENABLED) {
        return this.fetchViaTlsFallback(url, options, proxyOptions, log);
      }
      return proxyAwareFetch(url, options, proxyOptions);
    }
    // 结构性不支持（socks5 等 Bun 无法承载的出口）与"sidecar 暂时不可用"是
    // 两件事：前者重试一万次也是同一个结果，必须快速失败且不带 retry-after，
    // 否则每条请求都要等一次 19s 超时 + 一次重启。
    const configuredProxy = resolveEffectiveProxyUrl(url, proxyOptions).url;
    if (configuredProxy && !/^https?:\/\//i.test(configuredProxy)) {
      const scheme = configuredProxy.split(":")[0];
      warnTransport(log, `${scheme} 出口不受 Bun 传输支持；请改用 http(s) 代理或设置 OPENCODE_TRANSPORT=off`);
      return new Response(JSON.stringify({
        type: "error",
        error: {
          type: "UpstreamTransportError",
          message: `OpenCode lane does not support ${scheme} proxies; use an http(s) proxy or OPENCODE_TRANSPORT=off.`,
        },
      }), {
        status: 503,
        headers: {
          "content-type": "application/json",
          "x-transport-error-type": "unsupported-proxy",
        },
      });
    }
    // Never downgrade to Node undici here. OpenCode fingerprints the client TLS/HTTP
    // stack: Bun (the sidecar) is served, while Node/undici is answered with a
    // quota-shaped 429 that is not a real quota. A silent downgrade therefore
    // burns egress health and sessions. Fail retryably so the caller can wait
    // for ASIP to rotate the IP.
    // 上游 ce060c79：undici 的 OpenSSL ClientHello 会被拒成 quota 形状的 429，
    // 但 wreq-js 送同一份 cipher 列表能过。所以 sidecar 不可用、又没有配代理时，
    // 这里退到它（要 OPENCODE_TLS_FALLBACK=on 才开）；没装 wreq-js 就回可重试的 503。
    // 代理判据只认 configuredProxy（= 连接代理 || 环境变量代理，NO_PROXY 已经算过），
    // 不自己再读一遍 process.env —— 那会在 NO_PROXY 放行时把能直连的路挡掉。
    if (!configuredProxy && TLS_FALLBACK_ENABLED) {
      return this.fetchViaTlsFallback(url, options, proxyOptions, log);
    }
    // 具体原因由 transport 侧写在这次调用自己的 options 上：60s 连接超时、上游无首字节、
    // sidecar 启动失败是三种完全不同的故障，之前都报同一句 "sidecar unavailable"。
    // 不读模块级变量：那种单值在并发下是别人的失败。
    const transportFailure = options.transportFailure || "unknown";
    warnTransport(log, `Bun transport unavailable for ${url} (${transportFailure}); refusing Node fallback`);
    return syntheticTransportError(
      `OpenCode free lane requires the Bun transport; sidecar unavailable (${transportFailure}).`,
      transportFailure,
    );
  }

  // Free tier moved from /zen/v1 to /inference/v1 (OpenCode v2); /zen/v1 now
  // answers every free request with 403 FreeTierError.
  buildUrl(model) {
    const base = this.config.baseUrl;
    if (isResponsesModel(model)) return `${base}/inference/v1/responses`;
    if (isMessagesModel(model)) return `${base}/inference/v1/messages`;
    return `${base}/inference/v1/chat/completions`;
  }

  buildHeaders(credentials, stream = true, url = "") {
    const raw = credentials?.rawHeaders || {};
    const lower = {};
    for (const [k, v] of Object.entries(raw)) lower[k.toLowerCase()] = v;

    const downstreamUa = lower["user-agent"] || "";
    const isOpencodeDownstream = hasValidOpencodeVersion(downstreamUa);

    const session = credentials?.[SESSION_FIELD] || this.prepareRequestCredentials({ credentials })[SESSION_FIELD];

    // Mirrors the v2 CLI. Upstream needs x-opencode-session-id next to
    // x-opencode-session, and rejects any x-opencode-request (v1 only) with 403.
    const headers = {
      "Content-Type": "application/json",
      "Authorization": "Bearer public",
      "User-Agent": isOpencodeDownstream ? downstreamUa : OPENCODE_UA,
      "x-opencode-client": lower["x-opencode-client"] || OPENCODE_CLIENT,
      "x-opencode-session": session,
      "x-opencode-session-id": session,
      "x-session-affinity": session,
      "x-session-id": session,
      "x-opencode-project": lower["x-opencode-project"] || "global",
      "Accept": stream ? "text/event-stream" : "*/*",
    };
    if (url.endsWith("/messages")) headers["anthropic-version"] = ANTHROPIC_API_VERSION;
    // v2 CLI project/trace headers (local addition, kept across the port).
    applyOpencodeTransportHeaders(headers, { rawHeaders: raw, identity: session });
    return headers;
  }
}

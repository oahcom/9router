import { getAdapter } from "../driver.js";
import { parseJson } from "../helpers/jsonCol.js";
import { boundedSerializeField, safeStringifyRecord } from "../helpers/boundedJson.js";

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB total in-memory buffer ceiling
const DEFAULT_MAX_BUFFER_ITEMS = 200;
const MIN_MAX_RECORD_BYTES = 64 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;
const DROP_WARN_INTERVAL_MS = 10_000;

let cachedConfig = null;
let cachedConfigTs = 0;

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envRequestLogs = process.env.ENABLE_REQUEST_LOGS;
    if (envRequestLogs !== undefined) {
      const enabled = envRequestLogs.toLowerCase() === "true";
      cachedConfig = {
        enabled,
        maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
        batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
        flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
        maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
      };
      cachedConfigTs = Date.now();
      return cachedConfig;
    }
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

let writeBuffer = [];
let writeBufferBytes = 0;
let droppedBufferCount = 0;
let lastDropWarnTs = 0;
let flushTimer = null;
let isFlushing = false;

function getBufferLimits(config) {
  const envBytes = parseInt(process.env.OBSERVABILITY_MAX_BUFFER_BYTES || "", 10);
  const envItems = parseInt(process.env.OBSERVABILITY_MAX_BUFFER_ITEMS || "", 10);
  const maxBufferBytes = Number.isFinite(envBytes) && envBytes > 0 ? envBytes : DEFAULT_MAX_BUFFER_BYTES;
  const batchSize = Number.isFinite(config?.batchSize) && config.batchSize > 0 ? config.batchSize : DEFAULT_BATCH_SIZE;
  const maxBufferItems = Number.isFinite(envItems) && envItems > 0
    ? envItems
    : Math.max(batchSize * 10, DEFAULT_MAX_BUFFER_ITEMS);
  return { maxBufferBytes, maxBufferItems };
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const sensitiveKeys = ["authorization", "x-api-key", "cookie", "token", "api-key"];
  const sanitized = { ...headers };
  for (const key of Object.keys(sanitized)) {
    if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) delete sanitized[key];
  }
  return sanitized;
}

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = Math.random().toString(36).substring(2, 8);
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

function truncateField(obj, maxSize) {
  return boundedSerializeField(obj, maxSize);
}

function prepareBufferedEntry(item, config) {
  const id = item?.id || generateDetailId(item?.model);
  const timestamp = item?.timestamp || new Date().toISOString();
  const maxJsonSize = Number.isFinite(config?.maxJsonSize) && config.maxJsonSize > 0
    ? config.maxJsonSize
    : DEFAULT_MAX_JSON_SIZE;
  const maxRecordBytes = Math.max(maxJsonSize * 6, MIN_MAX_RECORD_BYTES);

  // Avoid mutating caller-owned request objects when stripping sensitive headers.
  let requestForLog = item?.request;
  if (requestForLog && typeof requestForLog === "object" && !Array.isArray(requestForLog) && requestForLog.headers) {
    requestForLog = { ...requestForLog, headers: sanitizeHeaders(requestForLog.headers) };
  }

  const record = {
    id,
    provider: item?.provider || null,
    model: item?.model || null,
    connectionId: item?.connectionId || null,
    timestamp,
    status: item?.status || null,
    latency: truncateField(item?.latency || {}, Math.min(maxJsonSize, 4096)),
    tokens: truncateField(item?.tokens || {}, Math.min(maxJsonSize, 4096)),
    request: truncateField(requestForLog, maxJsonSize),
    providerRequest: truncateField(item?.providerRequest, maxJsonSize),
    providerResponse: truncateField(item?.providerResponse, maxJsonSize),
    response: truncateField(item?.response, maxJsonSize),
    pxpipe: item?.pxpipe !== undefined ? truncateField(item.pxpipe, Math.min(maxJsonSize, 4096)) : undefined,
  };

  const serializedData = safeStringifyRecord(record, maxRecordBytes);
  const bytes = Buffer.byteLength(serializedData, "utf8");

  return {
    id: record.id,
    timestamp: record.timestamp,
    provider: record.provider,
    model: record.model,
    connectionId: record.connectionId,
    status: record.status,
    serializedData,
    bytes,
  };
}

async function flushToDatabase() {
  if (isFlushing) return;
  if (writeBuffer.length === 0) return;
  isFlushing = true;
  try {
    // Drain buffer in bounded chunks (loop in case more pushed during await)
    while (writeBuffer.length > 0) {
      const db = await getAdapter();
      const config = await getObservabilityConfig();
      const chunkSize = Math.max(1, config.batchSize || DEFAULT_BATCH_SIZE);
      const items = writeBuffer.splice(0, chunkSize);
      for (const entry of items) {
        writeBufferBytes = Math.max(0, writeBufferBytes - (entry.bytes || 0));
      }

      db.transaction(() => {
        for (const entry of items) {
          try {
            db.run(
              `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, provider = excluded.provider, model = excluded.model, connectionId = excluded.connectionId, status = excluded.status, data = excluded.data`,
              [entry.id, entry.timestamp, entry.provider, entry.model, entry.connectionId, entry.status, entry.serializedData]
            );
          } catch (itemErr) {
            console.error("[requestDetailsRepo] Skipping unwriteable record:", entry.id, itemErr?.message || itemErr);
          }
        }

        const cnt = db.get(`SELECT COUNT(*) as c FROM requestDetails`);
        if (cnt && cnt.c > config.maxRecords) {
          db.run(
            `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
            [cnt.c - config.maxRecords]
          );
        }
      });
    }
  } catch (e) {
    console.error("[requestDetailsRepo] Batch write failed:", e);
  } finally {
    isFlushing = false;
    if (writeBuffer.length === 0) writeBufferBytes = 0;
  }
}

export async function saveRequestDetail(detail) {
  const config = await getObservabilityConfig();
  if (!config.enabled) {return;}

  // Bound and pre-serialize on enqueue so raw multi-MB request/response objects
  // are never retained in writeBuffer waiting for the flush timer.
  const entry = prepareBufferedEntry(detail, config);
  const { maxBufferBytes, maxBufferItems } = getBufferLimits(config);

  writeBuffer.push(entry);
  writeBufferBytes += entry.bytes;

  let droppedNow = 0;
  while (writeBuffer.length > 1 && (writeBuffer.length > maxBufferItems || writeBufferBytes > maxBufferBytes)) {
    const evicted = writeBuffer.shift();
    writeBufferBytes = Math.max(0, writeBufferBytes - (evicted?.bytes || 0));
    droppedBufferCount++;
    droppedNow++;
  }
  if (droppedNow > 0) {
    const now = Date.now();
    if (now - lastDropWarnTs >= DROP_WARN_INTERVAL_MS) {
      lastDropWarnTs = now;
      console.warn(
        `[requestDetailsRepo] writeBuffer limit reached (items=${writeBuffer.length}/${maxBufferItems}, bytes=${writeBufferBytes}/${maxBufferBytes}); dropped ${droppedNow} oldest record(s) (totalDropped=${droppedBufferCount})`
      );
    }
  }

  // Trigger immediate flush if batch threshold reached.
  // flushToDatabase() drains buffer in bounded chunks, so all pushes during await are persisted.
  if (writeBuffer.length >= config.batchSize || writeBufferBytes >= Math.floor(maxBufferBytes / 2)) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDatabase().catch(() => {});
    }, config.flushIntervalMs);
  }
}

export const __test__ = {
  sanitizeHeaders,
  truncateField,
  getBufferStats: () => ({
    length: writeBuffer.length,
    bytes: writeBufferBytes,
    dropped: droppedBufferCount,
    isFlushing,
  }),
  flushNow: () => flushToDatabase(),
  resetForTest: () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    writeBuffer = [];
    writeBufferBytes = 0;
    droppedBufferCount = 0;
    lastDropWarnTs = 0;
    cachedConfig = null;
    cachedConfigTs = 0;
  },
};

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = db.all(
    `SELECT data FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map((r) => parseJson(r.data, {}));

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM requestDetails WHERE id = ?`, [id]);
  return row ? parseJson(row.data, null) : null;
}

const _shutdownHandler = async () => {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writeBuffer.length > 0) await flushToDatabase();
};

function ensureShutdownHandler() {
  process.off("beforeExit", _shutdownHandler);
  process.off("SIGINT", _shutdownHandler);
  process.off("SIGTERM", _shutdownHandler);
  process.off("exit", _shutdownHandler);

  process.on("beforeExit", _shutdownHandler);
  process.on("SIGINT", _shutdownHandler);
  process.on("SIGTERM", _shutdownHandler);
  process.on("exit", _shutdownHandler);
}

ensureShutdownHandler();

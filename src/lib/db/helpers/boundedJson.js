/**
 * Bounded, size-aware JSON serialization helpers for observability/telemetry payloads.
 *
 * Guarantees:
 * - Never calls raw `JSON.stringify(largeObject)` before enforcing a size budget.
 * - Detaches `_preview` from any parent V8 SlicedString backing store.
 * - Handles circular references, BigInt, excessive nesting, and throwing getters/toJSON
 *   without throwing or aborting a batch transaction.
 */

const DEFAULT_MAX_SIZE = 5 * 1024;
const DEFAULT_PREVIEW_LENGTH = 200;
const DEFAULT_MAX_DEPTH = 32;
const DEFAULT_MAX_SCAN_NODES = 50_000;
const EXACT_STRING_SCAN_LIMIT = 4 * 1024;

function detachString(str) {
  if (!str) return "";
  // Copying through Buffer guarantees V8 allocates a standalone flat string
  // instead of a SlicedString retaining a multi-MB parent string.
  return Buffer.from(str, "utf8").toString("utf8");
}

function estimateJsonStringLength(str) {
  const len = str.length;
  // Avoid charCodeAt() scanning on large strings: in V8 that flattens lazy
  // ConsStrings and allocates ~1x the string size on the heap.
  if (len > EXACT_STRING_SCAN_LIMIT) {
    return { length: len + 2, estimated: true };
  }
  let extra = 2; // surrounding quotes
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
      extra += 1;
    } else if (code < 32) {
      extra += 5; // \u00XX
    }
  }
  return { length: len + extra, estimated: false };
}

function isOmittedObjectValue(v) {
  const t = typeof v;
  return t === "undefined" || t === "function" || t === "symbol";
}

function serializeBoundedInternal(root, options = {}) {
  const maxSize = Number.isFinite(options.maxSize) && options.maxSize > 0
    ? Math.floor(options.maxSize)
    : DEFAULT_MAX_SIZE;
  const previewLength = Number.isFinite(options.previewLength) && options.previewLength >= 0
    ? Math.floor(options.previewLength)
    : DEFAULT_PREVIEW_LENGTH;
  const maxDepth = Number.isFinite(options.maxDepth) && options.maxDepth > 0
    ? Math.floor(options.maxDepth)
    : DEFAULT_MAX_DEPTH;
  const maxScanNodes = Number.isFinite(options.maxScanNodes) && options.maxScanNodes > 0
    ? Math.floor(options.maxScanNodes)
    : DEFAULT_MAX_SCAN_NODES;

  let out = "";
  let preview = "";
  let totalSize = 0;
  let exceeded = false;
  let estimated = false;
  let scannedNodes = 0;
  let hadDegradedValue = false;
  const ancestors = new Set();

  function appendToken(token) {
    totalSize += token.length;
    if (preview.length < previewLength) {
      const rem = previewLength - preview.length;
      preview += token.length <= rem ? token : token.slice(0, rem);
    }
    if (!exceeded) {
      if (totalSize > maxSize) {
        exceeded = true;
        out = "";
      } else {
        out += token;
      }
    }
  }

  function appendJsonString(str) {
    const remainingBudget = exceeded ? 0 : (maxSize - totalSize);
    // Only invoke JSON.stringify on strings guaranteed to be small enough
    // that worst-case escaping cannot cause a large transient allocation.
    if (!exceeded && str.length <= remainingBudget) {
      const encoded = JSON.stringify(str);
      appendToken(encoded);
      return;
    }

    // String exceeds remaining budget: never stringify the whole string.
    if (preview.length < previewLength) {
      const rem = previewLength - preview.length;
      const snippet = JSON.stringify(str.slice(0, rem));
      preview += snippet.length <= rem ? snippet : snippet.slice(0, rem);
    }
    if (exceeded) {
      // Already over budget: O(1) length accounting without flattening ConsStrings.
      totalSize += str.length + 2;
      if (str.length > EXACT_STRING_SCAN_LIMIT) estimated = true;
    } else {
      const est = estimateJsonStringLength(str);
      totalSize += est.length;
      if (est.estimated) estimated = true;
    }
    if (!exceeded && totalSize > maxSize) {
      exceeded = true;
      out = "";
    }
  }

  function visit(rawValue, depth) {
    if (exceeded && scannedNodes >= maxScanNodes) {
      estimated = true;
      return;
    }
    scannedNodes++;

    let val = rawValue;
    if (val !== null && typeof val === "object") {
      // Respect safe toJSON() (e.g. Date), catching hostile implementations.
      let toJsonFn;
      try {
        toJsonFn = val.toJSON;
      } catch {
        hadDegradedValue = true;
        appendJsonString("[Unserializable]");
        return;
      }
      if (typeof toJsonFn === "function") {
        try {
          val = toJsonFn.call(val, "");
        } catch {
          hadDegradedValue = true;
          appendJsonString("[Unserializable]");
          return;
        }
      }
    }

    if (val === null) {
      appendToken("null");
      return;
    }

    const t = typeof val;
    if (t === "string") {
      appendJsonString(val);
      return;
    }
    if (t === "number") {
      appendToken(Number.isFinite(val) ? String(val) : "null");
      return;
    }
    if (t === "boolean") {
      appendToken(val ? "true" : "false");
      return;
    }
    if (t === "bigint") {
      hadDegradedValue = true;
      appendJsonString(String(val));
      return;
    }
    if (t === "undefined" || t === "function" || t === "symbol") {
      appendToken("null");
      return;
    }

    // Object / Array
    if (ancestors.has(val)) {
      hadDegradedValue = true;
      appendJsonString("[Circular]");
      return;
    }
    if (depth >= maxDepth) {
      hadDegradedValue = true;
      appendJsonString("[MaxDepth]");
      return;
    }

    ancestors.add(val);
    try {
      if (Array.isArray(val)) {
        appendToken("[");
        const len = val.length;
        for (let i = 0; i < len; i++) {
          if (exceeded && scannedNodes >= maxScanNodes) {
            estimated = true;
            break;
          }
          if (i > 0) appendToken(",");
          let elem;
          try {
            elem = val[i];
          } catch {
            hadDegradedValue = true;
            appendJsonString("[Unserializable]");
            continue;
          }
          if (isOmittedObjectValue(elem)) {
            appendToken("null");
          } else {
            visit(elem, depth + 1);
          }
        }
        appendToken("]");
      } else {
        appendToken("{");
        let keys;
        try {
          keys = Object.keys(val);
        } catch {
          hadDegradedValue = true;
          appendToken("}");
          return;
        }
        let first = true;
        for (let i = 0; i < keys.length; i++) {
          if (exceeded && scannedNodes >= maxScanNodes) {
            estimated = true;
            break;
          }
          const key = keys[i];
          let prop;
          try {
            prop = val[key];
          } catch {
            hadDegradedValue = true;
            if (!first) appendToken(",");
            first = false;
            appendJsonString(key);
            appendToken(":");
            appendJsonString("[Unserializable]");
            continue;
          }
          if (isOmittedObjectValue(prop)) continue;
          if (!first) appendToken(",");
          first = false;
          appendJsonString(key);
          appendToken(":");
          visit(prop, depth + 1);
        }
        appendToken("}");
      }
    } finally {
      ancestors.delete(val);
    }
  }

  visit(root, 0);

  return {
    exceeded,
    json: exceeded ? null : out,
    totalSize,
    preview: detachString(preview),
    estimated,
    hadDegradedValue,
  };
}

/**
 * Bounded replacement for `truncateField(obj, maxSize)`.
 * Preserves `{ _truncated: true, _originalSize, _preview }` when oversized,
 * and returns a detached JSON-safe clone when within budget.
 */
export function boundedSerializeField(obj, maxSize = DEFAULT_MAX_SIZE, options = {}) {
  const target = obj ?? {};
  const res = serializeBoundedInternal(target, { ...options, maxSize });
  if (res.exceeded) {
    const truncated = {
      _truncated: true,
      _originalSize: res.totalSize,
      _preview: res.preview,
    };
    if (res.estimated) {
      truncated._originalSizeEstimated = true;
    }
    return truncated;
  }
  try {
    return JSON.parse(res.json);
  } catch {
    return {
      _truncated: true,
      _originalSize: res.totalSize,
      _preview: res.preview,
      _degraded: true,
    };
  }
}

/**
 * Serialize a complete requestDetail record to a bounded JSON string.
 * Never throws; degrades cleanly to an observable metadata-only record on overflow or failure.
 */
export function safeStringifyRecord(record, maxRecordBytes = 64 * 1024) {
  try {
    const res = serializeBoundedInternal(record ?? {}, {
      maxSize: maxRecordBytes,
      previewLength: DEFAULT_PREVIEW_LENGTH,
    });
    if (!res.exceeded && typeof res.json === "string") {
      return res.json;
    }
    return JSON.stringify({
      id: typeof record?.id === "string" ? record.id : null,
      timestamp: typeof record?.timestamp === "string" ? record.timestamp : new Date().toISOString(),
      provider: typeof record?.provider === "string" ? record.provider : null,
      model: typeof record?.model === "string" ? record.model : null,
      connectionId: typeof record?.connectionId === "string" ? record.connectionId : null,
      status: typeof record?.status === "string" ? record.status : null,
      _degraded: true,
      _reason: "record_size_limit_exceeded",
      _originalSize: res.totalSize,
      _preview: res.preview,
    });
  } catch (err) {
    return JSON.stringify({
      id: typeof record?.id === "string" ? record.id : null,
      timestamp: new Date().toISOString(),
      provider: typeof record?.provider === "string" ? record.provider : null,
      model: typeof record?.model === "string" ? record.model : null,
      status: typeof record?.status === "string" ? record.status : null,
      _degraded: true,
      _reason: "serialization_error",
      _error: String(err?.message || err).slice(0, 200),
    });
  }
}

/**
 * Bounded JSON stringifier for log files / diagnostics.
 * Never throws and never allocates unbounded strings for oversized inputs.
 */
export function boundedStringify(value, maxBytes = 1024 * 1024, options = {}) {
  try {
    const res = serializeBoundedInternal(value ?? null, {
      ...options,
      maxSize: maxBytes,
    });
    if (!res.exceeded && typeof res.json === "string") {
      return res.json;
    }
    return JSON.stringify({
      _truncated: true,
      _originalSize: res.totalSize,
      ...(res.estimated ? { _originalSizeEstimated: true } : {}),
      _preview: res.preview,
    });
  } catch (err) {
    return JSON.stringify({
      _degraded: true,
      _reason: "serialization_error",
      _error: String(err?.message || err).slice(0, 200),
    });
  }
}

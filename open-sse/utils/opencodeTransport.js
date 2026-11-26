import http from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import path from "node:path";
import { OPENCODE_TRANSPORT_CONFIG } from "../config/runtimeConfig.js";
import { assertEgressTargetAllowed, normalizeString, resolveEffectiveProxyUrl } from "./proxyResolution.js";
import { bumpEgressGeneration, generationFor } from "./egressGeneration.js";

const TRANSPORT_PATH = "/forward";
const SIDECAR = path.join("scripts", "opencode-transport.mjs");

let active = null;
let starting = null;
let retryAt = 0;
let startGen = 0;
let lastResetAt = 0;

// 同一批并发请求会同时撞上坏 socket，各自 retire 一次就是一场 spawn 风暴
// （实测一次失败放大成 95 次 spawn）。冷却窗把这一批压成一次重启；窗宽取
// retryCooldownMs，默认 5s —— 足够覆盖同一批，又不至于把几十秒后一条独立
// 的失败一起挡在门外干等满超时才 503。
//
// 名字带 take 是因为它会占掉这个窗口：返回 true 的同时把 lastResetAt 推到 now，
// 别让调用方以为这是个纯判断。
function takeResetSlot() {
  const now = Date.now();
  if (now - lastResetAt < OPENCODE_TRANSPORT_CONFIG.retryCooldownMs) return false;
  lastResetAt = now;
  return true;
}

// sidecar 按 (proxy, generation) 分桶复用 socket。旧的模块级整数有两个问题：
// ① 任意一条线出事就 bump，连累另外 5 个端口；② asip 单方面重启隧道时本进程
// 不知情，整数不动，僵尸 socket 被一直复用（诊断第十三、十四节）。现在按端口
// 分账；无参调用（opencode.js 换线分支）仍保留全局 bump 语义，行为不变。
export function bumpTransportGeneration(proxyUrl = null) {
  return bumpEgressGeneration(proxyUrl, { force: true });
}

function portLabel(proxyUrl) {
  const m = /:(\d+)\/?$/.exec(String(proxyUrl || "").trim());
  return m ? `port ${m[1]}` : "direct";
}

/**
 * L0 socket 失败的统一入口：让这一条请求所用端口的池化连接立刻失效。
 * 只改 key，不 close dispatcher、不杀进程 —— 同进程里其它在途请求仍持有旧
 * session 引用，不受影响。header-timeout / upstream-timeout 也走这里，好让
 * 上层 45s 重放拿到全新 session，而不是重演同一条半开连接。
 */
function invalidatePortConnections(proxyUrl, log, reason) {
  const before = generationFor(proxyUrl);
  bumpEgressGeneration(proxyUrl);
  const after = generationFor(proxyUrl);
  if (before !== after) {
    transportWarn(log, `socket failure (${reason}); dropped pooled sessions on ${portLabel(proxyUrl)}`);
  }
  return after;
}

function available() {
  return OPENCODE_TRANSPORT_CONFIG.mode !== "off" && Date.now() >= retryAt;
}

function sidecarPath() {
  return normalizeString(process.env.OPENCODE_TRANSPORT_SCRIPT) || path.join(process.cwd(), SIDECAR);
}

function block(error) {
  retryAt = Date.now() + OPENCODE_TRANSPORT_CONFIG.failureBackoffMs;
  // 这里是模块级 spawn 失败的兜底（没有请求上下文，拿不到 log）：
  // 调用方拿到 synthetic 503 时会用带 tag 的 warnTransport 再报一次。
  console.warn("[OpenCodeTransport] " + error.message);
  stop();
}

function killChild(transport) {
  try { transport.child.kill("SIGKILL"); } catch { }
}

function stop() {
  const current = active;
  active = null;
  starting = null;
  startGen++;
  if (current) killChild(current);
}

// 单个请求失败不代表共享 sidecar 该被砍：其余在途的 SSE 还在它上面跑。
// 只摘掉 active（新请求开新进程），旧进程等在途归零再杀。不能按时长强杀：
// 正常大上下文流可持续数分钟，30s 兜底会把健康响应连同挂死请求一起截断。
// 挂死请求由响应头超时、调用方 abort 和流式 stall 超时负责收尾；父进程退出时
// sidecar 的 ppid 看门狗负责回收，因而不需要定时 SIGKILL 兜底。
function retire() {
  const current = active;
  active = null;
  if (!current) return;
  if (current.inflight > 0) {
    current.retired = true;
    return;
  }
  killChild(current);
}

function start() {
  if (starting) return starting;
  retryAt = 0;
  // stop() 可能在 spawn 等待期间发生：此时这个 promise 已被作废，settle 后
  // 再写入 active 会把旧 sidecar 复活，下次 stop() 就杀不到它（进程泄漏）。
  const gen = startGen;
  console.log("[OpenCodeTransport] " + `starting sidecar: ${OPENCODE_TRANSPORT_CONFIG.bunBin} ${sidecarPath()}`);
  starting = new Promise((resolve, reject) => {
    const token = randomBytes(24).toString("hex");
    // 父进程已经决定这条请求走哪条出口（payload.proxy 为 null 即直连）。
    // 若把 HTTP(S)_PROXY 继承给 Bun，sidecar 会在 proxy:null 时回退到 env 代理，
    // 把父进程判定的 direct 请求重新推进公共出口池——私有地址绕行在真正发请求的
    // 进程里失效。sidecar 内的出口只允许由 payload.proxy 决定。
    const childEnv = { ...process.env, OPENCODE_TRANSPORT_TOKEN: token, OPENCODE_TRANSPORT_PORT: "0" };
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
      "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
      delete childEnv[name];
    }
    const child = spawn(OPENCODE_TRANSPORT_CONFIG.bunBin, [sidecarPath()], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let output = "";
    let stderr = "";
    let runtimeStderr = "";
    const timer = setTimeout(() => finish(new Error("sidecar did not report ready")), OPENCODE_TRANSPORT_CONFIG.readyTimeoutMs);

    function finish(error, port) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        starting = null;
        try { child.kill("SIGKILL"); } catch { }
        block(error);
        reject(error);
        return;
      }
      if (gen !== startGen) {
        try { child.kill("SIGKILL"); } catch { }
        reject(new Error("superseded"));
        return;
      }
      active = { child, port, token, inflight: 0, retired: false };
      starting = null;
      resolve(active);
    }

    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/READY (\d+)/);
      if (match) finish(null, Number(match[1]));
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr = `${stderr}${text}`.slice(-2000);
      if (!settled) return;
      // READY 之后 sidecar 的运行期诊断不能再只留在 2KB 启动错误缓存里：
      // 中途断流发生在响应头之后，父进程这里原本看不到任何日志。
      runtimeStderr += text;
      const lines = runtimeStderr.split(/\r?\n/);
      runtimeStderr = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) console.error(line);
      }
    });
    child.on("error", (error) => finish(new Error(`spawn failed: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (!settled) finish(new Error(`sidecar exited (${code ?? signal}) ${stderr}`.trim()));
      else if (active?.child === child) active = null;
    });
  });
  return starting;
}

async function ensure() {
  if (!available()) return null;
  if (active) return active;
  try {
    return await start();
  } catch {
    return null;
  }
}

function headerObject(headers) {
  if (!headers) return {};
  if (typeof headers.entries === "function" && !Array.isArray(headers)) {
    return Object.fromEntries(headers.entries());
  }
  return { ...headers };
}

export function forward(transport, payload, signal, headerTimeoutMs = 0) {
  return new Promise((resolve, reject) => {
    let body = JSON.stringify(payload);
    let headerTimer = null;
    // 在途计数覆盖到响应体结束，不只是响应头：SSE 的 body 流还在跑的时候
    // 退役 sidecar 照样会掐断它。
    let settled = false;
    // AbortSignal listeners are kept in Node's gcPersistentSignals set, and every listener
    // closes over this scope (including the serialized body). If the listener is never
    // removed, the signal, the request and the whole body stay reachable forever -- that
    // was the bulk of the retained heap. Remove it in done().
    let onAbort = null;
    transport.inflight++;
    const done = () => {
      if (settled) return;
      settled = true;
      if (onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch { /* ignore */ }
        onAbort = null;
      }
      transport.inflight--;
      if (transport.retired && transport.inflight === 0) killChild(transport);
    };
    let request;
    try {
      request = http.request({
        host: "127.0.0.1",
        port: transport.port,
        path: TRANSPORT_PATH,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-transport-token": transport.token,
        },
      }, (response) => {
        if (headerTimer) clearTimeout(headerTimer);
        response.on("close", done);
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
          else if (value != null) headers.set(key, value);
        }
        resolve(new Response(Readable.toWeb(response), {
          status: response.statusCode || 502,
          statusText: response.statusMessage || "",
          headers,
        }));
      });
    } catch (error) {
      // http.request 同步抛错（header 非法、fd 耗尽）时不会有 error 事件，
      // 不在这里归还计数会让 retire() 等到 30s 兜底才回收进程。
      done();
      reject(error);
      return;
    }
    request.on("error", (error) => {
      if (headerTimer) clearTimeout(headerTimer);
      done();
      reject(error);
    });
    if (headerTimeoutMs > 0) {
      headerTimer = setTimeout(() => {
        const timeout = new Error(`upstream header timeout (${headerTimeoutMs}ms)`);
        timeout.transportTimeout = true;
        request.destroy(timeout);
      }, headerTimeoutMs);
      headerTimer.unref?.();
    }
    if (signal) {
      if (signal.aborted) {
        request.destroy(new Error("aborted"));
        return;
      }
      onAbort = () => request.destroy(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
    request.end(body);
    // Drop the only strong reference to the serialized body: pooled sockets keep this
    // request's listeners alive (Node keeps them reachable), and the response/error
    // closures share
    // this scope. Without this line every in-flight-at-the-time body stays reachable.
    body = null;
  });
}

/**
 * 等响应头的预算。非流式给 0（不设限）：长生成可能在响应头返回前就超过该值。
 *
 * 流式按实际请求体字节数缩放 —— 等首字节等的是上游 prefill，而 prefill 时间
 * 随 prompt 体量增长（同一出口实测 1000KB≈7.1s、2000KB≈10s；p90 444KB 桶
 * TTFT 27.9s）。固定 20s 只够判小请求，300–600KB 的正常请求会被判成假超时，
 * 进而换线 → 重放 → 还是同一出口 → 503。所以：
 *   - 每次尝试（首发/换线重放）都从本发起算、同一把尺（2026-11-16 裁决）：
 *     headerTimeoutMs(10s) + 每 500KB 加 headerTimeoutPer500kbMs(25s)，
 *     封顶 headerTimeoutMaxMs(55s)。0/小 body 仍取 10s，快判语义不变。
 *   - 重放 = max(首次预算, headerTimeoutReplayMs)：默认 10s 与首发同尺
 *     （45s 重放地板取消——地板曾让 trap 线白挂 45s 后照样 503）。
 *
 * 上限留在 base 的 60s 连接超时以内：超过它 base 的 connectCtrl 先 abort，
 * 这个预算形同虚设，失败时客户端还要白等满 60s。
 *
 * @param {boolean} streamBody - 流式才设限（非流式 0）
 * @param {boolean} replayBudget - 换线后的重放
 * @param {number} [bodyBytes=0] - 实际请求体字节数；未知按 0（行为与旧版一致）
 */
export function resolveHeaderTimeoutMs(streamBody, replayBudget, bodyBytes = 0) {
  if (!streamBody) return 0;
  const base = OPENCODE_TRANSPORT_CONFIG.headerTimeoutMs;
  // 拿不到体量（NaN/负数）就不缩放：不能因为缺一个数就编出一个假预算。
  const bytes = Number.isFinite(bodyBytes) && bodyBytes > 0 ? bodyBytes : 0;
  // 按字节线性比例：每 500KB 加 headerTimeoutPer500kbMs。0/小 body 四舍五入后
  // 仍是 base，快判语义不变。
  const scaled = base + (bytes / (500 * 1024)) * OPENCODE_TRANSPORT_CONFIG.headerTimeoutPer500kbMs;
  const firstTry = Math.min(scaled, OPENCODE_TRANSPORT_CONFIG.headerTimeoutMaxMs);
  if (!replayBudget) return firstTry;
  return Math.min(
    Math.max(firstTry, OPENCODE_TRANSPORT_CONFIG.headerTimeoutReplayMs),
    OPENCODE_TRANSPORT_CONFIG.headerTimeoutMaxMs,
  );
}

// log 由执行器递进来（可为空）：传输层失败也要能按会话/tag/req= 归档，
// 之前这里全是裸 console.warn，线上只能看到时间戳（审查发现）。
function transportWarn(log, message) {
  if (log && typeof log.warn === "function") log.warn("TRANSPORT", message);
  else console.warn("[OpenCodeTransport] " + message);
}

export async function fetchViaTransport(url, options = {}, proxyOptions = null, log = null) {
  // 失败原因写进本次调用自己的 options，调用方读自己的那份。
  // 不能用模块级变量：并发下读到的是别人的失败。
  const noteFailure = (reason) => {
    options.transportFailure = reason;
    return null;
  };
  // 闸在 available() 之前：能不能发请求是配置问题，许不许发给这个目标不是。
  // 只装在 proxyFetch 里等于没装 —— auto 模式下 executor 先问 sidecar。
  await assertEgressTargetAllowed(typeof url === "string" ? url : url.toString());
  if (!available()) return noteFailure(OPENCODE_TRANSPORT_CONFIG.mode === "off" ? "mode-off" : "sidecar-backoff");
  if (normalizeString(proxyOptions?.vercelRelayUrl)) return noteFailure("vercel-relay");
  if (typeof options.body !== "string" || !options.body) return noteFailure("body-not-string");

  const target = typeof url === "string" ? url : url.toString();
  const { url: proxyUrl } = resolveEffectiveProxyUrl(target, proxyOptions);
  // Bun 1.4.4 的 FetchSession 只接受 http(s) 代理：给 socks5:// 会抛
  // TypeError UnsupportedProxyProtocol（2026-10-28 实测，http 目标会被当成
  // 直连所以旧测试没暴露）。这里返回 null 让调用方给出"配置不支持"的明确
  // 结果，而不是让它进 attempt 循环把 19s 超时重放两遍。
  if (proxyUrl && !/^https?:\/\//i.test(proxyUrl)) return noteFailure(`unsupported-proxy:${proxyUrl.split(":")[0]}`);
  const streamBody = typeof options.body === "string" && /"stream"\s*:\s*true/.test(options.body);
  // 首字节预算按真实发出字节数缩放：这里已经在发 body 了，量一次成本远小于
  // 一次假超时（换线 + 重放 + 503）。
  const headerTimeoutMs = resolveHeaderTimeoutMs(
    streamBody,
    options.replayBudget === true,
    Buffer.byteLength(options.body, "utf8"),
  );
  // 每次 attempt 一条规范单行（2026-11-15 主人：逻辑链不完整就不能信）。
  // kind=first|replay + body 字节 + 生效预算 + 实际等到 + 结局，按 req= 可把
  // 「进来→判停→换线→重放→收场」整条链拼出来；也是验证首字节预算公式
  // （base+15s/500KB）的唯一数据来源。TX-ATTEMPT 前缀保证可数：一次尝试一行。
  const _txBodyBytes = Buffer.byteLength(options.body, "utf8");
  const _txKind = options.replayBudget === true ? "replay" : "first";
  const logAttempt = (outcome) => {
    transportWarn(log,
      `TX-ATTEMPT ${_txKind} budget=${headerTimeoutMs}ms body=${_txBodyBytes}B`
      + ` waited=${Date.now() - attemptStart}ms -> ${outcome}`);
  };

  // A sidecar whose upstream fetch failed may hold a stale pooled socket or a
  // proxy that just reset. Restarting Bun is cheap and clears both; retry the
  // same payload once before declaring the transport unavailable.
  let attemptStart = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    attemptStart = Date.now();
    const transport = await ensure();
    if (!transport) {
      logAttempt(available() ? "sidecar-start-failed" : "sidecar-backoff");
      return noteFailure(available() ? "sidecar-start-failed" : "sidecar-backoff");
    }

    try {
      const response = await forward(transport, {
        url: target,
        method: options.method || "POST",
        headers: headerObject(options.headers),
        body: options.body,
        reqId: log?.opencodeRequestId || undefined,
        proxy: proxyUrl || null,
        sessionGeneration: generationFor(proxyUrl),
        // 0 = 不设上限（非流式：长生成可能在响应头返回前就超过 19s）
        timeoutMs: headerTimeoutMs,
      }, options.signal, headerTimeoutMs);
      if (response.headers.get("x-transport-error") === "1") {
        const detail = await response.text().catch(() => "");
        // sidecar 自己在 19s 处中止并回 504（timeout:true）：语义等同
        // forward 的 headerTimeout，必须走同一套 30s 冷却。否则每条撞上死
        // 出口的请求都会 retire 一次 sidecar，退化成 spawn 风暴。
        let upstreamTimeout = false;
        try { upstreamTimeout = JSON.parse(detail)?.timeout === true; } catch { }
        transportWarn(log, 
          `upstream fetch failed (attempt ${attempt + 1}/2)${upstreamTimeout ? " [timeout]" : ""}: ${detail.slice(0, 300)}`
        );
        if (upstreamTimeout) {
          invalidatePortConnections(proxyUrl, log, "upstream-timeout");
          // 同一出口（同一 proxyUrl）重试必然再等满一次超时：attempt 1 只是把
          // 20s 变成 40s。这里只负责清掉可能僵死的池化 socket，请求本身直接
          // 交回上层换出口；冷却避免同一批并发超时把 sidecar 反复杀穿。
          if (takeResetSlot()) {
            transportWarn(log, "sidecar reported upstream timeout; restarting sidecar to drop stale socket");
            retire();
          } else {
            transportWarn(log, "sidecar reported upstream timeout; reset throttled, fail fast");
          }
          logAttempt("upstream-timeout");
          return noteFailure("upstream-timeout");
        }
        // sidecar 报的是上游 fetch 失败（非超时）：UND_ERR_SOCKET /
        // ECONNRESET，即「对端已经把连接关了」。这不是整条线坏了，换线、
        // 直连都治不了；丢掉本端口的池化 session 后用全新连接重打一次
        // 成本极低（实测 p50 7s），且不会像 header-timeout 那样白等 20s。
        invalidatePortConnections(proxyUrl, log, "upstream-fetch-failed");
        if (attempt === 0) {
          transportWarn(log, "retrying once on a fresh connection (same egress)");
          logAttempt("upstream-fetch-failed:retry-fresh-connection");
          continue;
        }
        if (takeResetSlot()) {
          retire();
        }
        logAttempt("upstream-fetch-failed");
        return noteFailure("upstream-fetch-failed");
      }
      logAttempt(`headers status=${response.headers.get("x-transport-status") || response.status || 200}`);
      return response;
    } catch (error) {
      // 调用方放弃 = base.execute 的 60s connect timeout，或客户端自己断开。
      // 这条路上 sidecar 里一定还挂着那条不回头的 socket：以前这里直接 return null，
      // 于是 a) executor 把「60s 没拿到响应头」说成 "sidecar unavailable"，
      // b) 池子没人清，下一个请求继续复用死 socket，要等 Bun 的 idleTimeout 才自愈
      // （实测一整段 2 分钟的同形态 503）。retire 掉，让下一条请求从干净进程开始。
      // 冷却复用下面 transportTimeout 的节流，避免每个超时都 spawn 一次。
      if (options.signal?.aborted || error.name === "AbortError") {
        invalidatePortConnections(proxyUrl, log, "caller-aborted");
        if (takeResetSlot()) {
          transportWarn(log, "caller aborted before headers; retiring sidecar to drop stale socket");
          retire();
        }
        logAttempt("caller-aborted");
        return noteFailure(options.signal?.aborted ? "caller-aborted" : "abort-error");
      }
      // 响应头超时 = 出口路径死了（sidecar 本身活着）。不重启 sidecar 再试一次
      // （同一代理必然再挂），直接交给上层换另一条出口，把 60s 白等压到 20s。
      if (error.transportTimeout) {
        invalidatePortConnections(proxyUrl, log, "header-timeout");
        // 超时的常见成因是 Bun 的池化 socket 已死（隧道静默断开、本地仍 ESTAB），
        // 同一 sidecar 会一直复用它 → 后续每条请求都白等满超时。重启 sidecar 才
        // 能清池；冷却避免同一批并发超时把 sidecar 反复杀穿。
        if (takeResetSlot()) {
          transportWarn(log, `${error.message}; restarting sidecar to drop stale socket`);
          retire();
        } else {
          transportWarn(log, `${error.message}; sidecar reset throttled, fail fast`);
        }
        logAttempt("header-timeout");
        return noteFailure("header-timeout");
      }
      transportWarn(log, `forward failed (attempt ${attempt + 1}/2): ${error.message}`);
      // socket hang up 多半是别的请求刚把共享 sidecar 退役了，不是本请求的
      // 上游有问题。此时重试会再开一个 sidecar，把一次失败放大成雪崩。
      if (error.code === "ECONNRESET" || error.code === "EPIPE") {
        invalidatePortConnections(proxyUrl, log, `sidecar-socket-reset:${error.code}`);
        if (attempt === 0) {
          logAttempt(`socket-reset-${error.code}:retry`);
          continue;
        }
        return noteFailure(`sidecar-socket-reset:${error.code}`);
      }
      invalidatePortConnections(proxyUrl, log, "forward-failed");
      if (attempt === 0) {
        retire();
        continue;
      }
      logAttempt(`forward-failed:${error.message}`);
      return noteFailure(`forward-failed:${error.message}`);
    }
  }
  return noteFailure("transport-exhausted");
}

const EXIT_HOOK = Symbol.for("ninerouter.opencodeTransport.exitHook");
if (!globalThis[EXIT_HOOK]) {
  globalThis[EXIT_HOOK] = true;
  // 只挂 exit：SIGINT/SIGTERM 上主动 process.exit(0) 会与 db 层同期注册的
  // 冲洗处理器竞争（先注册先执行），把 WAL 里未落盘的请求详情一起带走。
  // 信号路径交给 db/gateway 自己收尾，sidecar 由 ppid 看门狗 2s 内自退。
  process.once("exit", stop);
}

export function resetTransport() {
  stop();
  retryAt = 0;
}

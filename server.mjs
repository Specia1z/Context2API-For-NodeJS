/**
 * Context API Relay — OpenAI + Anthropic (Claude Code) compatible endpoint
 * =========================================================================
 *
 * Uses Vercel AI SDK v7 to proxy requests to the Context API Gateway.
 *
 * Endpoints:
 *   OpenAI-compatible:
 *     GET  /health              Health check
 *     GET  /v1/models           Model list (both IDs)
 *     POST /v1/chat/completions Chat completions (stream & non-stream)
 *
 *   Anthropic-compatible (Claude Code drop-in):
 *     GET  /v1/models                Model list (Anthropic format; header-negotiated)
 *     POST /v1/messages              Messages API (sync + SSE stream)
 *     POST /v1/messages/count_tokens Token counting
 *
 * Usage:
 *   cp .env.example .env    # add your CONTEXT_API_KEY
 *   npm install && npm start
 *
 * Then point Claude Code to:  http://localhost:8000
 *   export ANTHROPIC_BASE_URL=http://localhost:8000/v1
 *   export ANTHROPIC_API_KEY=<RELAY_API_KEY or any value if unset>
 */

import "dotenv/config";
import os from "node:os";
// Must run before the AI SDK issues its first upstream request: it builds its
// own fetch internally, so a tuned connection pool can only be attached
// globally. Node's default is UNBOUNDED, which measured 55% lower throughput
// and 3.7x worse p99 tail latency under load. See src/core/transport.mjs.
import { configureTransport } from "./src/core/transport.mjs";
configureTransport();

import express from "express";
import { PORT, HOST, CONTEXT_GATEWAY_URL, RELAY_API_KEY, getModels, modelsAreLive } from "./src/config.mjs";
import {
  refreshKeysFromPool,
  refreshModels,
  getGatewayCount,
  onUpstreamQuota,
  setKeyBackend,
  keyBackend,
  pushUsageToPool,
  USAGE_PUSH_SEC,
} from "./src/gateway.mjs";
import { config, validateConfig } from "./src/core/config.mjs";
import { PoolService } from "./src/pool/service.mjs";
import { createBackend } from "./src/pool/backend.mjs";
import { registerAnthropicRoutes } from "./src/anthropic.mjs";
import { registerOpenAIRoutes } from "./src/openai.mjs";
import { registerResponsesRoutes } from "./src/responses.mjs";
import { registerGeminiRoutes } from "./src/gemini.mjs";
import { ENABLE_UPSTREAM_SENTINEL, ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK } from "./src/config.mjs";
import { notifyQuotaExhausted, checkQuotaAtStartup } from "./src/sentinel.mjs";
import { verifyMailer } from "./src/mailer.mjs";
import { sweepStaleProfiles } from "./src/pool/fingerprint.mjs";

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

validateConfig();

const app = express();
app.use(express.json({ limit: "10mb" }));

app.use((_req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "*");
  res.header("Access-Control-Allow-Methods", "*");
  if (_req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

registerAnthropicRoutes(app);
registerOpenAIRoutes(app);
registerResponsesRoutes(app);
registerGeminiRoutes(app);

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

let startupQuotaCheckAttempted = false;
function maybeRunStartupQuotaCheck(reason) {
  if (!ENABLE_UPSTREAM_SENTINEL || !ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK || startupQuotaCheckAttempted) return;
  if (getGatewayCount() === 0) {
    console.log(`[sentinel] 启动额度检查等待 key${reason ? ` (${reason})` : ""}`);
    return;
  }
  startupQuotaCheckAttempted = true;
  checkQuotaAtStartup().catch((e) => {
    console.warn(`[sentinel] 启动额度检查异常: ${e?.message || e}`);
  });
}

// ---------------------------------------------------------------------------
// Key source
//
// Three topologies, one code path. The relay never branches on which is active
// beyond this block — everything downstream talks to the backend interface.
//
//   embedded : POOL_MODE=embedded — the pool runs in THIS process. Key changes
//              are visible immediately (the store invalidates the snapshot the
//              relay reads), so there is no polling and no staleness window.
//   remote   : ACCOUNT_POOL_URL is set — poll a separate pool service.
//   static   : neither — CONTEXT_API_KEY only.
// ---------------------------------------------------------------------------

let poolService = null;

if (config.pool.mode === "embedded") {
  // Reclaim browser profiles left by killed processes. Registration and
  // fingerprinting each launch a browser, and a hard kill skips their cleanup —
  // measured 769 orphaned ctx-fp-* directories in temp before this.
  try {
    const swept = sweepStaleProfiles();
    if (swept) console.log(`[pool] 已清理 ${swept} 个残留浏览器 profile`);
  } catch { /* best effort */ }

  poolService = new PoolService(config).start();
  app.use("/api", poolService.router());
  setKeyBackend(createBackend({ config, poolService }));

  // Re-sync the relay's gateway set whenever the pool's accounts change.
  //
  // Event-driven rather than polled: the store already broadcasts its own
  // mutations, so a key registered or disabled here is usable (or gone) on the
  // very next request instead of up to a refresh interval later. Coalesced on a
  // microtask because one batch registration fires hundreds of mutations and
  // rebuilding the gateway map per row would be pure waste.
  let resyncQueued = false;
  poolService.store.onMutate(() => {
    if (resyncQueued) return;
    resyncQueued = true;
    queueMicrotask(() => {
      resyncQueued = false;
      refreshKeysFromPool().catch(() => {});
    });
  });

  refreshKeysFromPool()
    .then(() => refreshModels())
    .then(() => maybeRunStartupQuotaCheck("embedded pool ready"))
    .catch(() => {});
} else if (config.pool.url) {
  setKeyBackend(createBackend({ config }));
  console.log(`[pool] remote pool: ${config.pool.url} (refresh every ${config.pool.refreshSec}s)`);
  // Fire-and-forget so the bundle needs no top-level await (SEA needs CJS).
  refreshKeysFromPool()
    .then(() => refreshModels())
    .then(() => maybeRunStartupQuotaCheck("account-pool initial refresh"))
    .catch(() => {});
  setInterval(() => {
    refreshKeysFromPool()
      .then(() => maybeRunStartupQuotaCheck("account-pool refresh"))
      .catch(() => {});
  }, config.pool.refreshSec * 1000);
} else {
  refreshModels().catch(() => {});
}

// Not-found catch-all — MUST be registered last. Express matches in order, so
// mounting this before the pool router (added above, conditionally) would make
// every /api/* request 404 even though the router exists.
app.use((_req, res) => {
  res.status(404).json({
    type: "error",
    error: { type: "not_found", message: `Unknown endpoint: ${_req.method} ${_req.path}` },
  });
});

// Push per-key usage so the pool can join runtime counters with real balances.
// Embedded mode still does this on a timer rather than per request: batching a
// minute of counters into one call keeps the hot path free of any bookkeeping.
if (keyBackend() && USAGE_PUSH_SEC > 0) {
  setInterval(() => { pushUsageToPool().catch(() => {}); }, USAGE_PUSH_SEC * 1000);
}

// Refresh the live model catalog hourly so new upstream models appear without a
// restart. Best-effort; falls back to the last good list on failure.
setInterval(() => { refreshModels().catch(() => {}); }, 60 * 60 * 1000);

if (getGatewayCount() === 0 && !keyBackend()) {
  console.error("FATAL: 需要 CONTEXT_API_KEY，或设置 ACCOUNT_POOL_URL / POOL_MODE=embedded 从号池取 key。");
  process.exit(1);
}
if (getGatewayCount() === 0) {
  console.warn("[pool] no keys available yet — requests will return 503 until the account pool provides ctx_ keys.");
}

// Upstream quota sentinel: when the gateway account hits its spend cap (402
// quota_for_entity_exceeded), every key fails the same way. Register a hook so
// the sentinel sends one alert + probes a random key every PROBE_INTERVAL_SEC
// until a request succeeds, then alerts recovery. Notification channels (SMTP /
// webhook) are optional and configured independently.
if (ENABLE_UPSTREAM_SENTINEL) {
  console.log(`[sentinel] 已启用；启动检查=${ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK ? "开启" : "关闭"}；恢复探测间隔见 PROBE_INTERVAL_SEC`);
  onUpstreamQuota((detail) => notifyQuotaExhausted(detail));
  verifyMailer().catch(() => {}); // surface SMTP config problems at startup
  maybeRunStartupQuotaCheck(keyBackend() ? "waiting for pool keys" : "static keys");
}

/** Wrap an IPv6 literal in brackets, as a URL requires. */
function urlHost(addr) {
  return addr.includes(":") ? `[${addr}]` : addr;
}

/**
 * Addresses the operator can actually open, for a wildcard bind.
 *
 * "0.0.0.0" and "::" are not reachable addresses — printing them verbatim gave
 * the unusable "http://:::8000". Substituting "localhost" fixed the syntax but
 * was worse in practice: on a remote server localhost is the one address that
 * does NOT reach the box from outside, so the banner told the operator nothing.
 *
 * Enumerating the real interfaces is what makes the banner useful on a server.
 * Link-local (fe80::) addresses are dropped: they need a zone index to dial and
 * would only add noise. Loopback is appended last as the local-testing case.
 */
function reachableAddresses(host) {
  if (host && host !== "0.0.0.0" && host !== "::") return [urlHost(host)];

  const wantsV6 = host === "::" || !host;
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.internal) continue;
      const v6 = a.family === "IPv6" || a.family === 6;
      if (v6 && !wantsV6) continue;           // 0.0.0.0 cannot serve IPv6
      if (v6 && a.address.startsWith("fe80")) continue; // link-local
      out.push(urlHost(a.address));
    }
  }
  out.push("localhost");
  return out;
}

app.listen(PORT, HOST, () => {
  const addrs = reachableAddresses(HOST);
  // The first entry is the primary link; the rest are listed under it so a
  // multi-homed server does not hide the address the operator actually uses.
  const shown = `${addrs[0]}:${PORT}`;
  const wildcard = HOST === "0.0.0.0" || HOST === "::" || !HOST;
  // 0.0.0.0 accepts IPv4 ONLY. A client reaching the box over IPv6 gets a
  // connection refused with no hint why, so the bind family is stated outright.
  const family =
    HOST === "0.0.0.0" ? "仅 IPv4"
      : HOST === "::" || !HOST ? "IPv4 + IPv6 双栈"
        : HOST.includes(":") ? "仅 IPv6" : "仅 IPv4";

  console.log("=".repeat(60));
  console.log("  Context API Relay (Node.js + AI SDK v7)");
  console.log("=".repeat(60));
  console.log(`  Listening:           http://${shown}`);
  console.log(`  Bind:                ${HOST || "::"}  (${family}${wildcard ? " · 所有网卡" : ""})`);
  // One line per address, capped: this machine enumerates nine, and joining
  // them produced a 400-character line that pushed everything else off screen.
  const extra = addrs.slice(1, 4);
  for (const a of extra) console.log(`                       http://${a}:${PORT}`);
  if (addrs.length > 4) {
    console.log(`                       …另有 ${addrs.length - 4} 个地址`);
  }
  console.log(`  Health:              http://${shown}/health`);
  console.log(`  Admin:               http://${shown}/admin`);
  console.log(`  Gateway:             ${CONTEXT_GATEWAY_URL}`);
  console.log(`  Auth:                ${RELAY_API_KEY ? "ENABLED" : "DISABLED"}`);
  console.log(`  API Keys:            ${getGatewayCount()} loaded (round-robin)`);
  console.log(`  Key Source:          ${keyBackend()?.describe() ?? "static keys only"}`);
  console.log(`  Models:              ${modelsAreLive() ? `${getModels().length} (live from upstream)` : "拉取中… (上游 /config，未就绪前用兜底列表)"}`);
  console.log(`  Anthropic API:       POST /v1/messages (Claude Code compatible)`);
  console.log(`  OpenAI API:          POST /v1/chat/completions`);
  console.log(`  Codex API:           POST /v1/responses`);
  console.log(`  Gemini API:          POST /v1beta/models/{model}:generateContent`);
  console.log("=".repeat(60));
});

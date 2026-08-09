// ---------------------------------------------------------------------------
// Upstream quota sentinel
// ---------------------------------------------------------------------------
//
// The gateway account has a spend cap (e.g. limit: $5000). When it's hit, EVERY
// ctx_ key in the pool fails with 402 quota_for_entity_exceeded — it's not a
// per-key problem, so failover can't recover it. This module:
//
//   1. On the first quota error, emails an "上游额度不足" alert (once).
//   2. Enters "exhausted" mode and probes every PROBE_INTERVAL_SEC: pick a
//      random key, fire a tiny 1-token generateText at the gateway. A success
//      means the cap was lifted / reset → email "上游服务已恢复" and exit probe
//      mode. While exhausted it keeps probing; while healthy it does nothing.
//
// Probing talks to the gateway DIRECTLY (its own createGateway client), never
// through runWithFailover — otherwise a probe failure would re-fire the quota
// hook and loop. Best-effort throughout: missing notification config just logs.
//
// NOTE: because this client is built here rather than by gateway.mjs, it does
// NOT carry the file-part compatibility shim (see gateway.mjs). That is safe
// only while the probe payload stays text-only, as it is below. If this probe
// ever sends an image/document, route it through gateway.mjs's client factory.

import { generateText, createGateway } from "ai";
import {
  CONTEXT_GATEWAY_URL,
  ENABLE_UPSTREAM_SENTINEL,
  ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK,
  PROBE_INTERVAL_SEC,
  PROBE_MODEL,
  MAIL_CONFIGURED,
  ALERT_WEBHOOK_CONFIGURED,
  ALERT_WEBHOOK_TYPE,
} from "./config.mjs";
import { gatewaysSnapshot, maskKey, isUpstreamQuotaError, resetCreditEstimates } from "./gateway.mjs";
import { extractUpstreamError } from "./util.mjs";
import { sendAlert } from "./mailer.mjs";

// State machine: "healthy" (idle) ↔ "exhausted" (probing on a timer).
let _state = "healthy";
let _timer = null;
let _since = 0; // epoch ms the exhaustion started (for the recovery email)

/** Current sentinel status, surfaced on /health. */
export function sentinelStatus() {
  return {
    enabled: ENABLE_UPSTREAM_SENTINEL,
    startup_check: ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK,
    state: _state,
    since: _since ? new Date(_since).toISOString() : null,
    mail: MAIL_CONFIGURED,
    webhook: ALERT_WEBHOOK_CONFIGURED ? ALERT_WEBHOOK_TYPE : null,
  };
}

// notifyQuotaExhausted is the gateway hook target. Idempotent: only the first
// call (healthy→exhausted) sends the alert and starts the probe loop.
export function notifyQuotaExhausted(detail) {
  if (!ENABLE_UPSTREAM_SENTINEL) return;
  if (_state === "exhausted") return; // already alerted + probing
  _state = "exhausted";
  _since = Date.now();
  const msg = detail?.message || "(no detail)";
  console.error(`[sentinel] 上游额度耗尽 — ${msg}`);
  sendAlert(
    "⚠️ 上游服务额度不足",
    [
      "Context API 上游网关已达到消费额度上限，当前所有请求都会失败。",
      "",
      `错误详情: ${msg}`,
      `发生时间: ${new Date(_since).toLocaleString()}`,
      "",
      `中继将每 ${PROBE_INTERVAL_SEC}s 自动探测一次，恢复后会再发一封通知邮件。`,
    ].join("\n")
  ).catch(() => {});
  startProbing();
}

// Optional one-shot startup probe. Success only logs that the upstream is
// currently usable; account-level quota exhaustion reuses the normal alert path.
export async function checkQuotaAtStartup() {
  if (!ENABLE_UPSTREAM_SENTINEL || !ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK) return false;
  const entries = gatewaysSnapshot();
  if (entries.length === 0) {
    console.warn("[sentinel] 启动检查跳过：无可用 key");
    return false;
  }
  const entry = entries[Math.floor(Math.random() * entries.length)];
  console.log(`[sentinel] 启动额度检查：使用 ${maskKey(entry.key)} 探测一次`);
  try {
    await _sendProbe(entry.key);
    console.log("[sentinel] 启动额度检查通过：上游当前可用");
    return true;
  } catch (e) {
    const { status, code, message } = extractUpstreamError(e);
    if (isUpstreamQuotaError(status, code, message)) {
      notifyQuotaExhausted({ status, code, message });
    } else {
      console.log(`[sentinel] 启动额度检查未确认 (${code || status})：等待业务请求或下次探测`);
    }
    return false;
  }
}

function startProbing() {
  if (_timer) return;
  _timer = setInterval(() => { probeOnce().catch(() => {}); }, PROBE_INTERVAL_SEC * 1000);
  _timer.unref?.();
  console.log(`[sentinel] 进入探测模式，每 ${PROBE_INTERVAL_SEC}s 探测一次`);
}

function stopProbing() {
  if (_timer) { clearInterval(_timer); _timer = null; }
}

// _sendProbe performs the actual minimal upstream request for one key. Pulled
// out as an overridable seam so tests can drive probeOnce without a live
// gateway. Production path: a 1-token generateText at the gateway.
let _sendProbe = async (key) => {
  const gw = createGateway({ baseURL: CONTEXT_GATEWAY_URL, apiKey: key });
  await generateText({
    model: gw(PROBE_MODEL),
    messages: [{ role: "user", content: "ping" }],
    maxOutputTokens: 1,
  });
};

/** Test-only: override the per-key probe network call. */
export function __setProbeFn(fn) { _sendProbe = fn; }

/** Test-only: run a single probe cycle synchronously (the timer's tick body). */
export function __probeOnceForTest() { return probeOnce(); }

// probeOnce picks a random key and fires a minimal request at the gateway.
// Success → upstream recovered (email + exit probe mode). A quota error → still
// capped (stay quiet, keep probing). Any other error → transient, keep probing.
async function probeOnce() {
  const entries = gatewaysSnapshot();
  if (entries.length === 0) {
    console.warn("[sentinel] 探测跳过：无可用 key");
    return;
  }
  const entry = entries[Math.floor(Math.random() * entries.length)];
  try {
    await _sendProbe(entry.key);
    onRecovered(entry.key);
  } catch (e) {
    const { status, code, message } = extractUpstreamError(e);
    if (isUpstreamQuotaError(status, code, message)) {
      console.log(`[sentinel] 仍受限 (${maskKey(entry.key)}) — 继续探测`);
    } else {
      // A key-level / transient error on this random key doesn't prove recovery
      // either way; keep probing. Log quietly.
      console.log(`[sentinel] 探测未确认恢复 (${code || status}) — 继续探测`);
    }
  }
}

function onRecovered(key) {
  if (_state !== "exhausted") return;
  const downMs = Date.now() - _since;
  const mins = Math.round(downMs / 60000);
  console.log(`[sentinel] ✅ 上游已恢复 (探测 key ${maskKey(key)} 返回成功)，中断时长约 ${mins} 分钟`);
  sendAlert(
    "✅ 上游服务已恢复",
    [
      "Context API 上游网关探测成功，服务已恢复正常，请求可正常处理。",
      "",
      `恢复时间: ${new Date().toLocaleString()}`,
      `中断时长: 约 ${mins} 分钟`,
    ].join("\n")
  ).catch(() => {});
  // Local credit estimates are unreliable after an outage: recordUsage keeps
  // subtracting for requests that never actually succeeded upstream, so by the
  // time we recover every key can read as drained. Clearing them makes the next
  // pool refresh reseed from the authoritative balance instead of leaving the
  // router convinced the pool is empty.
  const cleared = resetCreditEstimates();
  if (cleared) console.log(`[sentinel] 已重置 ${cleared} 个 key 的本地积分估算，等待号池刷新重新播种`);

  _state = "healthy";
  _since = 0;
  stopProbing();
}

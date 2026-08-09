import { createGateway, wrapLanguageModel } from "ai";
import { CONTEXT_GATEWAY_URL, CONTEXT_API_KEYS, ENABLE_SESSION_AFFINITY, AFFINITY_TTL_MS, AFFINITY_MAX_ENTRIES, setModels, resolveModel } from "./config.mjs";
import { extractUpstreamError } from "./util.mjs";
import { logEvent, debugLog } from "./core/reqlog.mjs";

// ---------------------------------------------------------------------------
// Upstream compatibility shim — file-part data encoding
//
// TEMPORARY. This patches an upstream schema lag, not a bug of ours. See the
// removal condition at the bottom of this block.
//
// AI SDK v7 sends a file part's payload as a TAGGED UNION:
//     { type: "file", mediaType: "image/png",
//       data: { type: "data", data: "<base64>" } }
// The Context.ai gateway still validates the older V3 shape, where `data` is a
// bare scalar (string | Uint8Array | URL). It rejects the tagged object with
//     400 {"error":{"message":"Invalid input", "param":[... ]}}
//     path: ["prompt", <N>, "content", <i>]
//     'expected string, received object' / 'Input not instance of Uint8Array'
// This is NOT retryable and NOT key-level: every key in the pool hits the same
// validator, so runWithFailover/streamWithFailover cannot recover it. One
// pasted image fails the whole turn.
//
// Verified against the live gateway (scripts/probe-filepart.mjs, haiku-4.5,
// identical 1x1 PNG, sole variable = the shape of `data`):
//     data: {type:"data",data:"iVBOR…"}  → 400 Invalid input
//     data: "iVBOR…"                     → ACCEPTED
//
// Why here and not in the protocol converters: anthropic/openai/responses/
// gemini all emit VALID v7 input ({type:"image", image:<data-url>}); the SDK
// itself normalizes that into the tagged form well downstream of them. No
// amount of protocol-layer rewriting can prevent it. This is the single choke
// point where every request's model is built, so one shim covers all four
// protocols.
//
// REMOVE THIS once the upstream accepts the v7 tagged union. Re-run
// scripts/probe-filepart.mjs to check: if branch A is accepted, delete this
// block and the wrapLanguageModel call in rebuildGateways.
//
// INVERSION RISK: if the upstream ever moves to STRICT V4 validation, this
// shim flips from fix to defect — it would then be the thing corrupting
// requests. The probe script distinguishes the two cases (it reports
// "Inverted" when the tagged shape is the accepted one).
// ---------------------------------------------------------------------------

/**
 * Collapse v7's tagged file data into the V3 scalar the upstream expects.
 * Returns the input unchanged when it is already a scalar or an unrecognized
 * tag — an unknown variant is forwarded as-is rather than silently mangled, so
 * a future SDK addition surfaces as an upstream error we can see instead of
 * corrupted data we cannot.
 */
function flattenFileData(data) {
  if (!data || typeof data !== "object") return data; // already a bare string
  if (data instanceof Uint8Array || data instanceof URL) return data; // V3 scalar
  switch (data.type) {
    case "data":
      // Uint8Array must be encoded explicitly. Left raw it JSON-serializes to
      // {"0":1,"1":2,…}, which fails validation exactly like the tagged object.
      // (@ai-sdk/gateway's own maybeEncodeFileParts only reaches INTO the tag,
      // so once we flatten, that encoding step no longer applies.)
      return data.data instanceof Uint8Array
        ? Buffer.from(data.data).toString("base64")
        : data.data;
    case "url":
      return data.url instanceof URL ? data.url.toString() : data.url;
    case "text":
      // Inline text document → base64, matching how the relay's own document
      // conversion already encodes text/plain sources.
      return Buffer.from(String(data.text), "utf-8").toString("base64");
    case "reference":
      // Provider file references have no V3 scalar equivalent. Pass through:
      // the relay never produces these (no file-passthrough), and inventing an
      // encoding would be worse than an explicit upstream rejection.
      return data;
    default:
      return data;
  }
}

/** Rewrite one content part if it carries file data; else return it unchanged. */
function flattenPart(part) {
  // Tool results can embed file parts one level down (output.type === "content").
  if (part?.type === "tool-result" && part.output?.type === "content" && Array.isArray(part.output.value)) {
    let touched = false;
    const value = part.output.value.map((item) => {
      if (item?.type !== "file") return item;
      const data = flattenFileData(item.data);
      if (data === item.data) return item;
      touched = true;
      return { ...item, data };
    });
    return touched ? { ...part, output: { ...part.output, value } } : part;
  }
  if (part?.type !== "file" && part?.type !== "reasoning-file") return part;
  const data = flattenFileData(part.data);
  return data === part.data ? part : { ...part, data };
}

/**
 * Middleware: downgrade v7 file parts to the V3 wire shape.
 *
 * Copy-on-write — messages without file parts are passed through by reference,
 * so the overwhelmingly common text-only request costs one array walk and
 * allocates nothing.
 */
const downgradeFilePartsMiddleware = {
  transformParams: async ({ params }) => {
    let dirty = false;
    const prompt = params.prompt.map((message) => {
      if (!Array.isArray(message.content)) return message;
      let messageDirty = false;
      const content = message.content.map((part) => {
        const next = flattenPart(part);
        if (next !== part) messageDirty = true;
        return next;
      });
      if (!messageDirty) return message;
      dirty = true;
      return { ...message, content };
    });
    return dirty ? { ...params, prompt } : params;
  },
};

/**
 * Build the per-key client. The language model is wrapped with the
 * compatibility shim above; image models are untouched (they use a separate
 * upstream endpoint with its own schema).
 *
 * Note: `wrapProvider` is deliberately NOT used — it returns a plain object,
 * while every call site invokes the provider as a function (`gw(model)`), which
 * would break with "gw is not a function".
 */
function createGatewayClient(apiKey) {
  const provider = createGateway({ baseURL: CONTEXT_GATEWAY_URL, apiKey });
  const client = (modelId) =>
    wrapLanguageModel({ model: provider(modelId), middleware: downgradeFilePartsMiddleware });
  client.imageModel = (modelId) => provider.imageModel(modelId);
  return client;
}

/** Test-only: exercise the shim without constructing a gateway client. */
export const __downgradeFileParts = downgradeFilePartsMiddleware;

// ---------------------------------------------------------------------------
// Gateway clients (one per API key, round-robin)
// ---------------------------------------------------------------------------

// key → gateway client, deduped and reused across pool refreshes.
const gatewayByKey = new Map();
// Live entries: { key, gw } in round-robin order.
let gateways = [];
let roundRobinIndex = 0;

/** Number of live gateway entries (keys currently in rotation). */
export function getGatewayCount() {
  return gateways.length;
}

/** Shallow copy of the live entries ({ key, gw }) for the sentinel to probe a
 * random key directly, without disturbing round-robin or affinity state. */
export function gatewaysSnapshot() {
  return [...gateways];
}

// Keys cooling down after a "key exhausted/invalid" error (402/401/403):
//   key → epoch ms when it becomes eligible again.
const cooldownUntil = new Map();
const KEY_COOLDOWN_MS = parseInt(process.env.KEY_COOLDOWN_SEC || "300", 10) * 1000;

// Cap how many keys a SINGLE request will probe before giving up. Without this,
// a cold start against a pool full of exhausted keys makes the first request
// fail over across hundreds of dead keys (one upstream round-trip each) — tens
// of seconds. With the cap, each request probes at most N keys; the dead ones it
// touches get cooled down, so subsequent requests skip them and converge fast.
const MAX_FAILOVER_ATTEMPTS = parseInt(process.env.MAX_FAILOVER_ATTEMPTS || "8", 10);

// ---------------------------------------------------------------------------
// Credit-aware key selection
//
// Accounts are tiny (~600 credits ≈ $3) — one account barely covers one long
// Claude Code session, so WHICH key a session lands on and WHEN it jumps ship
// dominates cache economics (a key switch always cold-rewrites the prompt
// cache, and that cold write costs ∝ context size at switch time). Rules:
//   · new session      → richest available key (best odds of finishing on it)
//   · drain-class req  → poorest available key (haiku-tier / one-shot traffic
//                        has no cache value; let it eat tail credits instead
//                        of a healthy account)
//   · bound session    → stick, BUT if the bound key is nearly dry and the
//                        current context is still cheap to rewrite, proactively
//                        rebind to a rich key now (~15 credits) instead of
//                        being 402-forced later at full context (~110 credits)
//   · keys below LOW_CREDITS_DRAIN never take NEW sessions (drain-only)
//
// Credits come from the account pool (format=detail) and are decremented
// locally per request from usage × price, so the estimate stays live between
// pool refreshes. Keys without credit data (static CONTEXT_API_KEY) count as
// infinitely rich: preferred for sessions, never picked for drain.
// ---------------------------------------------------------------------------
const keyCredits = new Map(); // key → estimated remaining credits (float)

// Below this a key is "draining": serves existing bindings + drain-class only.
const LOW_CREDITS_DRAIN = parseInt(process.env.LOW_CREDITS_DRAIN || "150", 10);
// Proactive rebind only while the context is still cheap to cold-write.
const REBIND_MAX_TOKENS = parseInt(process.env.REBIND_MAX_TOKENS || "30000", 10);
// Pool pricing: 1000 credits = $5 → 200 credits per dollar.
const CREDITS_PER_DOLLAR = parseFloat(process.env.CREDITS_PER_DOLLAR || "200");

// Cheap/utility model tiers — requests to these are drain-class (no session
// cache worth protecting; Claude Code's topic/summary calls are haiku).
const DRAIN_MODEL_RE = /haiku|flash|mini|nano|lite/i;
export function isDrainModel(model) {
  return DRAIN_MODEL_RE.test(String(model || ""));
}

// $/MTok by model family. Cache multipliers: read=0.1x, 5m write=1.25x, 1h
// write=2x of input. Rough is fine — the pool's periodic sync corrects drift.
const PRICE_TABLE = [
  { re: /opus/i, inPerM: 5, outPerM: 25 },
  { re: /haiku/i, inPerM: 1, outPerM: 5 },
  { re: /gemini.*flash|flash/i, inPerM: 0.5, outPerM: 3 },
];
const PRICE_DEFAULT = { inPerM: 3, outPerM: 15 }; // sonnet-tier
function estimateCreditCost(usage, model) {
  const p = PRICE_TABLE.find((t) => t.re.test(model || "")) || PRICE_DEFAULT;
  const read = usage.cacheRead || 0;
  const w1h = usage.cacheWrite1h || 0;
  // No per-TTL split reported → attribute all cache writes to 5m (our default).
  const w5m = usage.cacheWrite5m || Math.max(0, (usage.cacheWrite || 0) - w1h);
  const uncached = Math.max(0, (usage.prompt || 0) - read - (usage.cacheWrite || 0));
  const usd =
    (uncached * p.inPerM +
      read * 0.1 * p.inPerM +
      w5m * 1.25 * p.inPerM +
      w1h * 2 * p.inPerM +
      (usage.completion || 0) * p.outPerM) / 1e6;
  return usd * CREDITS_PER_DOLLAR;
}

/** Estimated credits left on a key, or undefined when unknown (static keys). */
export function creditsOf(key) {
  return keyCredits.get(key);
}

/** Directly set a key's credit estimate (pool sync bootstrap, tests). */
export function setKeyCredits(key, credits) {
  if (key && typeof credits === "number") keyCredits.set(key, credits);
}

/**
 * Reconcile the live estimate with the pool's authoritative value.
 *
 * The pool's number comes from the upstream's own `checkAccess`, so it is the
 * truth; the local number is only an extrapolation from per-request price
 * estimates between refreshes. The rule used to be `min(local, pool)` to stop a
 * lagging refresh (default 30 min) from bouncing the estimate back up over
 * decrements we had already applied.
 *
 * That made the estimate a one-way ratchet: recordUsage only subtracts, and the
 * refresh could only subtract further. Any drift — a topped-up account, or a
 * spell where requests failed upstream while we kept charging local estimates —
 * decayed every key toward 0 with no way back. Routing then treats the whole
 * pool as drained while the pool DB still reports dozens of funded accounts.
 * That is exactly what happened after the 2026-08-09 account-level 402: the
 * relay went quiet for hours with healthy accounts sitting unused.
 *
 * Now the pool value wins when it is meaningfully higher, which is the only
 * shape real drift takes (a refill, or an over-charged local estimate). Small
 * upward differences are still ignored so a stale refresh cannot un-spend
 * requests the local counter has legitimately recorded since.
 */
const CREDIT_REFILL_RATIO = 1.2;

function setKeyCreditsFromPool(key, poolCredits) {
  const local = keyCredits.get(key);
  if (local === undefined) {
    keyCredits.set(key, poolCredits);
    return;
  }
  // Pool reports clearly more than we think we have → trust it and resync.
  // The `local <= 0` case matters most: a zeroed estimate can never climb out
  // on its own, and every key reaching 0 is what silently parks the pool.
  if (poolCredits > local * CREDIT_REFILL_RATIO || (local <= 0 && poolCredits > 0)) {
    keyCredits.set(key, poolCredits);
    return;
  }
  keyCredits.set(key, Math.min(local, poolCredits));
}

/**
 * Drop all local credit estimates so the next pool refresh reseeds them.
 *
 * Used when the upstream recovers from an account-level outage: during the
 * outage recordUsage keeps charging estimates for requests that never
 * succeeded, so the numbers on the other side are not trustworthy.
 */
export function resetCreditEstimates() {
  const n = keyCredits.size;
  keyCredits.clear();
  return n;
}

/** maskedKey → rounded credit estimate, for /v1/usage and /health. */
export function keyCreditsByMask() {
  const out = {};
  for (const [k, v] of keyCredits) out[maskKey(k)] = Math.round(v);
  return out;
}

/** Routing strategy label for status endpoints. */
export function routingStrategy() {
  return keyCredits.size > 0 ? "credit-aware" : "round-robin";
}

// rebuildGateways reconciles the live client set with the given key list:
// reuse existing clients, create clients for new keys, drop removed keys.
export function rebuildGateways(keys) {
  const seen = new Set();
  for (const key of keys) {
    if (!key) continue;
    seen.add(key);
    if (!gatewayByKey.has(key)) {
      gatewayByKey.set(key, { key, gw: createGatewayClient(key) });
    }
  }
  for (const key of [...gatewayByKey.keys()]) {
    if (!seen.has(key)) {
      gatewayByKey.delete(key);
      cooldownUntil.delete(key);
      keyCredits.delete(key);
    }
  }
  gateways = [...gatewayByKey.values()];
  if (roundRobinIndex >= gateways.length) roundRobinIndex = 0;
}

// Seed with static keys; the account pool (if configured) merges in more at runtime.
rebuildGateways(CONTEXT_API_KEYS);

// markKeyCooldown takes a key out of rotation for KEY_COOLDOWN_MS (e.g. after a
// 402 credits_exhausted). It auto-recovers when the cooldown elapses.
export function markKeyCooldown(key, reason) {
  if (!key) return;
  cooldownUntil.set(key, Date.now() + KEY_COOLDOWN_MS);
  logEvent("warn", "key", `${keyLabel(key)} 冷却 ${KEY_COOLDOWN_MS / 1000}s (${reason})`);
  reportBadKeyToPool(key, reason); // tell the pool to demote the owning account
}

export function keyAvailable(key) {
  const until = cooldownUntil.get(key);
  if (!until) return true;
  if (Date.now() >= until) {
    cooldownUntil.delete(key); // cooldown elapsed → eligible again
    return true;
  }
  return false;
}

/** How many keys are currently NOT in cooldown. Bounds failover attempts so a
 * fully-exhausted pool fails fast instead of re-hammering every key. */
export function availableCount() {
  let n = 0;
  for (const entry of gateways) if (keyAvailable(entry.key)) n++;
  return n;
}

// ---------------------------------------------------------------------------
// Upstream model catalog — pull the live model list from the gateway's /config
// endpoint (Vercel AI Gateway protocol) instead of hardcoding it. Tries each
// available key until one succeeds (a credit-exhausted key still lists models,
// but some keys 402 even on /config, so we fall through).
// ---------------------------------------------------------------------------
const AI_GATEWAY_PROTOCOL_VERSION = "0.0.1";

// Map an upstream /config model entry to an OpenAI /v1/models row.
function toOpenAIModel(m) {
  const owned = typeof m.id === "string" && m.id.includes("/") ? m.id.split("/")[0] : "context";
  return { id: m.id, object: "model", created: 0, owned_by: owned, ...(m.name && { name: m.name }), ...(m.modelType && { type: m.modelType }) };
}

/**
 * The upstream catalog exactly as `/config` returned it — pricing, tags,
 * descriptions and all.
 *
 * `toOpenAIModel` deliberately narrows each entry to the OpenAI-compatible
 * shape (id/object/created/owned_by/name/type) because that is what clients
 * expect from /v1/models. The console's catalog view needs the parts that
 * projection throws away, so the raw rows are kept here rather than re-fetched:
 * /config is ~190 KB and already pulled on the existing refresh timer.
 */
let _rawCatalog = [];

/** Raw upstream catalog rows. Empty until the first successful refresh. */
export function getRawCatalog() {
  return _rawCatalog;
}

// fetchUpstreamModels returns the live model list as OpenAI rows, or null if no
// key could reach /config. Only "language" models are kept by default.
export async function fetchUpstreamModels({ all = false } = {}) {
  const url = `${CONTEXT_GATEWAY_URL}/config`;
  for (const entry of gateways) {
    if (!keyAvailable(entry.key)) continue;
    try {
      const resp = await fetch(url, {
        headers: {
          Authorization: `Bearer ${entry.key}`,
          "ai-gateway-protocol-version": AI_GATEWAY_PROTOCOL_VERSION,
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      if (!Array.isArray(data?.models)) continue;
      const rows = data.models
        .filter((m) => m && m.id && (all || m.modelType === "language" || !m.modelType))
        .map(toOpenAIModel);
      if (rows.length) {
        // Only replace the cache on a successful, non-empty read — a partial
        // failure must not blank out a catalog the console is already showing.
        _rawCatalog = data.models.filter((m) => m && m.id);
        return rows;
      }
    } catch {
      // try the next key
    }
  }
  return null;
}

// refreshModels pulls the live catalog and stores it. Best-effort: keeps the
// previous (or fallback) list if no key can reach /config.
export async function refreshModels() {
  const models = await fetchUpstreamModels({ all: true });
  if (models) {
    setModels(models);
    logEvent("info", "models", `已加载 ${models.length} 个上游模型`);
  } else {
    logEvent("warn", "models", "上游目录不可用，使用兜底列表");
  }
  return models;
}

export function maskKey(key) {
  if (!key || key.length <= 16) return key || "?";
  return key.slice(0, 12) + "…" + key.slice(-4);
}

/**
 * Short, STABLE label for a key, for logs and the x-key-index header.
 *
 * Deliberately derived from the key itself rather than its position in
 * `gateways`. That array is rebuilt whenever the pool changes (an exhausted
 * account is dropped, a new one registers), and every entry after the removed
 * one shifts down — so a positional index silently starts referring to a
 * different key. In practice that made logs read as though a key that had just
 * been cooled down was still serving traffic:
 *
 *   18:56:21 ⚠ key ctx_514c2160…21ed 冷却 300s   ← key#18 at that moment
 *   18:56:23    pool keys 57 → 56                ← array rebuilt, indices shift
 *   18:57:49 ⚠ key ctx_53036868…1e2f 冷却 300s   ← a DIFFERENT key, also "key#18"
 *
 * The cooldown was working correctly the whole time (verified: 0 hits in 200
 * selections after cooling a key); only the label was ambiguous. Using the
 * key's own prefix means the same key always reads the same, across rebuilds.
 */
export function keyLabel(key) {
  if (!key) return "?";
  // ctx_514c2160abcd… → "514c2160". Long enough to be unique in a pool of
  // hundreds, short enough to keep the log column narrow.
  const body = key.startsWith("ctx_") ? key.slice(4) : key;
  return body.slice(0, 8);
}

// ---------------------------------------------------------------------------
// Session affinity — bind a session to one key so the per-key prompt cache
// keeps hitting across turns. sessionId → { key, touchedAt }. Stale bindings
// are evicted lazily on read + by a periodic sweep; capped to bound memory.
// ---------------------------------------------------------------------------
const _affinity = new Map();

const _affinitySweep = setInterval(() => {
  if (_affinity.size === 0) return;
  const cutoff = Date.now() - AFFINITY_TTL_MS;
  for (const [sid, v] of _affinity) if (v.touchedAt < cutoff) _affinity.delete(sid);
}, 60_000);
_affinitySweep.unref?.();

export function affinitySize() {
  return _affinity.size;
}

// affinityGet returns a usable bound entry (and refreshes its TTL), or null if
// unbound, stale, or the key is gone/cooling. affinitySet pins with LRU eviction.
function affinityGet(sessionId) {
  if (!ENABLE_SESSION_AFFINITY || !sessionId) return null;
  const v = _affinity.get(sessionId);
  if (!v) return null;
  if (Date.now() - v.touchedAt > AFFINITY_TTL_MS) { _affinity.delete(sessionId); return null; }
  const entry = gatewayByKey.get(v.key);
  if (!entry || !keyAvailable(v.key)) { _affinity.delete(sessionId); return null; }
  v.touchedAt = Date.now();
  return { ...entry, keyIndex: gateways.indexOf(entry) };
}

function affinitySet(sessionId, key) {
  if (!ENABLE_SESSION_AFFINITY || !sessionId) return;
  if (_affinity.size >= AFFINITY_MAX_ENTRIES) {
    let oldK = null, oldT = Infinity;
    for (const [k, v] of _affinity) if (v.touchedAt < oldT) { oldT = v.touchedAt; oldK = k; }
    if (oldK) _affinity.delete(oldK);
  }
  _affinity.set(sessionId, { key, touchedAt: Date.now() });
}

// nextEntry picks the key for a request. Selection order:
//   1. bound session key (with a proactive-rebind check, see below)
//   2. drain-class request → poorest non-drain-safe... poorest available key
//   3. new session / unbound → richest available key (falls back to round-robin
//      when no credit data is known, e.g. static keys only)
// If every key is cooling down, returns the next round-robin slot anyway
// (better than hard-fail).
//
// opts:
//   drain       — cheap/no-cache-value request; steer to the poorest key
//   inputTokens — local estimate of this request's input size; enables the
//                 proactive rebind (jump off a nearly-dry key while the
//                 context is still cheap to rewrite)
export function nextEntry(sessionId, opts = {}) {
  if (gateways.length === 0) {
    throw new Error("no upstream API keys available");
  }
  // Drain-class first — BEFORE the session binding. Claude Code's utility calls
  // (topic/summary, haiku-tier) carry the same session header as the main
  // conversation; letting them follow the binding would spend the rich key on
  // traffic with zero cache value. They never bind, never rebind.
  if (opts.drain) {
    const poor = poorestEntry();
    if (poor) return { ...poor, pinned: false };
    // no metered key available → fall through to normal selection
  }
  const bound = affinityGet(sessionId);
  if (bound) {
    // Proactive rebind: bound key nearly dry + context still small → pay a
    // cheap cold write on a rich key now instead of an expensive forced one
    // at full context later. Only when a meaningfully richer key exists.
    const bc = keyCredits.get(bound.key);
    if (
      bc !== undefined &&
      bc < LOW_CREDITS_DRAIN &&
      opts.inputTokens !== undefined &&
      opts.inputTokens > 0 &&
      opts.inputTokens < REBIND_MAX_TOKENS
    ) {
      const rich = richestEntry(bound.key);
      const rc = rich ? keyCredits.get(rich.key) : undefined;
      if (rich && (rc === undefined || rc >= LOW_CREDITS_DRAIN)) {
        _affinity.delete(sessionId);
        affinitySet(sessionId, rich.key);
        debugLog(`key 主动迁移 ${keyLabel(bound.key)} (~${Math.round(bc)}cr) → ${keyLabel(rich.key)} @${opts.inputTokens}tok`);
        return { ...rich, pinned: false };
      }
    }
    return { ...bound, pinned: true };
  }

  // Credit-aware placement only when we actually have credit data; an all-
  // static pool keeps plain round-robin so load still spreads across keys.
  const rich = keyCredits.size > 0 ? richestEntry() : null;
  if (rich) {
    if (sessionId && !opts.drain) affinitySet(sessionId, rich.key);
    return { ...rich, pinned: false };
  }

  // No credit data at all → plain round-robin over available keys.
  const n = gateways.length;
  for (let i = 0; i < n; i++) {
    const idx = roundRobinIndex % n;
    const entry = gateways[idx];
    roundRobinIndex = (roundRobinIndex + 1) % n;
    if (keyAvailable(entry.key)) {
      if (sessionId && !opts.drain) affinitySet(sessionId, entry.key);
      return { ...entry, keyIndex: idx, pinned: false };
    }
  }
  // All cooling down — return the next in line anyway.
  const idx = roundRobinIndex % n;
  const entry = gateways[idx];
  roundRobinIndex = (roundRobinIndex + 1) % n;
  return { ...entry, keyIndex: idx, pinned: false };
}

// richestEntry returns the available key with the most credits. Keys with
// unknown credits (static CONTEXT_API_KEY) rank above any known balance —
// they're not metered by the pool, so treat them as deepest. Keys below the
// drain threshold are excluded (they only serve existing bindings + drain
// traffic); if EVERY key is draining, the least-poor one is returned so new
// sessions still get served. Returns null when nothing is available.
function richestEntry(excludeKey) {
  let best = null, bestCr = -Infinity, fallback = null, fallbackCr = -Infinity;
  for (let i = 0; i < gateways.length; i++) {
    const entry = gateways[i];
    if (entry.key === excludeKey || !keyAvailable(entry.key)) continue;
    const cr = keyCredits.get(entry.key);
    const rank = cr === undefined ? Infinity : cr;
    if (rank >= LOW_CREDITS_DRAIN || cr === undefined) {
      if (rank > bestCr) { bestCr = rank; best = { ...entry, keyIndex: i }; }
    } else if (rank > fallbackCr) {
      fallbackCr = rank; fallback = { ...entry, keyIndex: i };
    }
  }
  return best || fallback;
}

// poorestEntry returns the available key with the FEWEST credits — drain-class
// traffic eats tail balances that would otherwise strand. Unknown-credit keys
// are never picked for drain (nothing to drain). Null when no metered key is
// available (caller falls through to normal selection).
function poorestEntry() {
  let worst = null, worstCr = Infinity;
  for (let i = 0; i < gateways.length; i++) {
    const entry = gateways[i];
    if (!keyAvailable(entry.key)) continue;
    const cr = keyCredits.get(entry.key);
    if (cr === undefined) continue;
    if (cr < worstCr) { worstCr = cr; worst = { ...entry, keyIndex: i }; }
  }
  return worst;
}

// nextGateway returns the next gateway factory (back-compat shape used by handlers).
export function nextGateway(sessionId) {
  return nextEntry(sessionId).gw;
}

// Errors that mean "this key is unusable" — failover to another key.
//
// Verified against the live upstream: a credit-exhausted ctx_key returns
//   HTTP 402  {"error":"credits_exhausted",
//              "message":"No credits remaining. Please upgrade or purchase a top-up."}
// while a fully-funded key on the SAME request never 402s (it reaches request
// validation). So 402 and 401 are unambiguously key-level (out of credit /
// bad auth). A bare 403, however, is NOT: the upstream also 403s for model
// permission / content-policy / WAF reasons that a full-credit key would hit
// too — treating those as "key exhausted" would cool down and demote a healthy
// account. So 403 counts as key-level ONLY when its code/message actually
// carries credit/quota/auth semantics; otherwise it's surfaced as-is.
const KEY_LEVEL_RE =
  /credits?_exhausted|no credits? remaining|insufficient_quota|insufficient_credit|out of credit|quota.*exceeded|payment.?required|top.?up/i;
export function isKeyLevelError(status, code, message) {
  if (status === 402 || status === 401) return true;
  const hasCreditSemantics =
    (typeof code === "string" && KEY_LEVEL_RE.test(code)) ||
    (typeof message === "string" && KEY_LEVEL_RE.test(message));
  if (status === 403) return hasCreditSemantics; // bare 403 → not a key problem
  return hasCreditSemantics;
}

// Upstream ACCOUNT/ENTITY-level quota cap — the whole gateway account hit its
// spend limit (e.g. "Quota limit exceeded ... Current spend: $5001.73, limit:
// $5000.00", code=quota_for_entity_exceeded). This is NOT a per-ctx_key problem:
// EVERY key in the pool will hit the same cap, so cooling down / demoting the
// key that happened to surface it is wrong. We detect it separately so callers
// can fire an alert + probe for recovery instead of churning through keys.
export function isUpstreamQuotaError(status, code, message) {
  if (typeof code === "string" && /quota_for_entity_exceeded/i.test(code)) return true;
  // Entity spend-cap phrasing from the gateway billing layer.
  if (typeof message === "string" && /quota limit exceeded[\s\S]*limit:\s*\$/i.test(message)) return true;
  return false;
}

// Quota-event hook — server.mjs registers a callback so the sentinel can react
// to upstream quota exhaustion (alert + start recovery probing) without gateway
// depending on the sentinel (avoids an import cycle).
let _onQuotaEvent = null;
export function onUpstreamQuota(cb) { _onQuotaEvent = typeof cb === "function" ? cb : null; }
function fireQuotaEvent(detail) {
  if (_onQuotaEvent) {
    try { _onQuotaEvent(detail); } catch (e) { logEvent("warn", "quota", `钩子异常: ${e.message}`); }
  }
}

// Transient errors — same key may recover on a retry (gateway hiccup, timeout,
// 429 throttle, 5xx, dropped socket). Common on a cold first message. Worth one
// re-attempt before surfacing rather than failing the whole turn.
export function isTransientError(status, code, message) {
  if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
  const re = /timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network|temporarily|overloaded|unavailable/i;
  if (typeof code === "string" && re.test(code)) return true;
  if (typeof message === "string" && re.test(message)) return true;
  return false;
}

/**
 * runWithFailover invokes fn(entry) and, on a key-level error (402/401/403),
 * cools down that key and retries with the next key — up to one full pass over
 * the pool. entry is { gw, key, keyIndex }. The last error is rethrown if every
 * key fails.
 */
/**
 * Error surfaced when every key is cooling down.
 *
 * Without this the router still hands out a key it already knows is unusable
 * (nextEntry falls through to "return the next in line anyway"), so each
 * request pays a full upstream round-trip before failing. Under a pool-wide
 * outage that turns every request into a multi-second hang instead of an
 * immediate, accurate error.
 */
function allKeysCoolingError() {
  const e = new Error(
    "所有上游 key 均在冷却中（额度耗尽或鉴权失败），请等待冷却结束或补充账号",
  );
  e.status = 503;
  e.code = "all_keys_cooling";
  return e;
}

export async function runWithFailover(fn, sessionId, routeOpts) {
  // Only fail over across keys that aren't already cooling down, and never probe
  // more than MAX_FAILOVER_ATTEMPTS keys in one request (cold-start protection).
  // Fail fast rather than probe a key already known to be cooling.
  if (availableCount() === 0 && gateways.length > 0) throw allKeysCoolingError();
  const attempts = Math.max(1, Math.min(availableCount(), MAX_FAILOVER_ATTEMPTS));
  let lastErr;
  let transientLeft = 2; // extra re-attempts for transient hiccups (cold first msg)
  for (let i = 0; i < attempts; i++) {
    const entry = nextEntry(sessionId, routeOpts);
    try {
      return await fn({ gw: entry.gw, key: entry.key, keyIndex: entry.keyIndex });
    } catch (e) {
      const { status, code, message } = extractUpstreamError(e);
      // Account-level spend cap: every key hits it, so don't cool/demote this
      // key. Fire the alert+probe hook and surface immediately.
      if (isUpstreamQuotaError(status, code, message)) {
        fireQuotaEvent({ status, code, message });
        throw e;
      }
      if (isKeyLevelError(status, code, message) && availableCount() > 0) {
        markKeyCooldown(entry.key, code || `HTTP ${status}`);
        clearAffinity(sessionId, entry.key); // bound key died → unpin, repick next loop
        lastErr = e;
        continue; // try the next still-available key
      }
      if (transientLeft > 0 && isTransientError(status, code, message)) {
        transientLeft--; lastErr = e; i--; // retry without cooling/consuming a slot
        debugLog(`key 瞬时错误 ${code || status}，重试 (剩 ${transientLeft})`);
        continue;
      }
      if (isKeyLevelError(status, code, message)) markKeyCooldown(entry.key, code || `HTTP ${status}`);
      throw e; // non-key error, or no more available keys → surface
    }
  }
  throw lastErr;
}

/**
 * streamWithFailover is like runWithFailover but for streaming handlers: it only
 * retries with another key while no bytes have been sent to the client yet
 * (res.headersSent === false). Once the stream has started, an error can't be
 * recovered — it's surfaced by the handler's own SSE error path.
 */
export async function streamWithFailover(res, fn, sessionId, routeOpts) {
  // Fail fast rather than probe a key already known to be cooling.
  if (availableCount() === 0 && gateways.length > 0) throw allKeysCoolingError();
  const attempts = Math.max(1, Math.min(availableCount(), MAX_FAILOVER_ATTEMPTS));
  let lastErr;
  let transientLeft = 2;
  for (let i = 0; i < attempts; i++) {
    const entry = nextEntry(sessionId, routeOpts);
    try {
      return await fn({ gw: entry.gw, key: entry.key, keyIndex: entry.keyIndex });
    } catch (e) {
      const { status, code, message } = extractUpstreamError(e);
      // Account-level spend cap: every key hits it. Fire the alert+probe hook
      // and surface immediately — switching keys can't recover it.
      if (isUpstreamQuotaError(status, code, message)) {
        fireQuotaEvent({ status, code, message });
        throw e;
      }
      if (!res.headersSent && isKeyLevelError(status, code, message) && availableCount() > 0) {
        markKeyCooldown(entry.key, code || `HTTP ${status}`);
        clearAffinity(sessionId, entry.key);
        lastErr = e;
        continue;
      }
      if (!res.headersSent && transientLeft > 0 && isTransientError(status, code, message)) {
        transientLeft--; lastErr = e; i--;
        debugLog(`key 瞬时错误 ${code || status}，重试流 (剩 ${transientLeft})`);
        continue;
      }
      if (isKeyLevelError(status, code, message)) markKeyCooldown(entry.key, code || `HTTP ${status}`);
      throw e;
    }
  }
  throw lastErr;
}

// clearAffinity unpins a session whose bound key just died, so the next attempt
// repicks fresh and re-binds. No-op if disabled or the binding isn't that key.
function clearAffinity(sessionId, key) {
  if (!ENABLE_SESSION_AFFINITY || !sessionId) return;
  const v = _affinity.get(sessionId);
  if (v && v.key === key) _affinity.delete(sessionId);
}

// ---------------------------------------------------------------------------
// Account pool key sync — pull ctx_ keys from the account-pool service
// ---------------------------------------------------------------------------

export const ACCOUNT_POOL_URL = (process.env.ACCOUNT_POOL_URL || "").replace(/\/$/, "");
export const ACCOUNT_POOL_TOKEN = process.env.ACCOUNT_POOL_TOKEN || "";
export const ACCOUNT_POOL_REFRESH_SEC = parseInt(process.env.ACCOUNT_POOL_REFRESH_SEC || "60", 10);

// The active key source. Installed by the entrypoint via setKeyBackend():
//   - EmbeddedBackend when the pool runs in this process (no polling, no HTTP)
//   - RemoteBackend   when it runs as a separate service
//   - null            when the relay runs on static CONTEXT_API_KEY only
// Keeping this behind one handle means the routing/failover code below never
// branches on deployment topology.
let _backend = null;

/** Install the key-source backend. @param {object|null} backend */
export function setKeyBackend(backend) {
  _backend = backend;
  if (backend) logEvent("info", "pool", `key 来源: ${backend.describe()}`);
}

export function keyBackend() {
  return _backend;
}

// reportBadKeyToPool tells the pool a key errored during use, so it can demote
// the owning account immediately instead of waiting for the next refresh.
// Fire-and-forget — the pool's own timer is the backstop, and a failed report
// must never slow down or fail the user's request that triggered it.
function reportBadKeyToPool(key, reason) {
  if (!_backend || !key) return;
  try {
    _backend.reportBadKey(key, reason);
  } catch {
    // best-effort
  }
}

// refreshKeysFromPool fetches active ctx_ keys from the pool and merges them
// with the static CONTEXT_API_KEY set. Prefers format=detail (keys + credits,
// feeds credit-aware routing); falls back to format=plain against an older
// pool build. Safe to call repeatedly.
export async function refreshKeysFromPool() {
  if (!_backend) return;
  try {
    const rows = await _backend.fetchKeys();
    const poolKeys = [];
    for (const row of rows ?? []) {
      if (!row?.key) continue;
      poolKeys.push(row.key);
      if (typeof row.credits === "number") setKeyCreditsFromPool(row.key, row.credits);
    }
    // Static keys always win and always persist: they are operator-configured
    // and must not disappear because the pool is briefly unreachable.
    const merged = [...new Set([...CONTEXT_API_KEYS, ...poolKeys])];
    const before = gateways.length;
    rebuildGateways(merged);
    if (gateways.length !== before) {
      logEvent("info", "pool", `keys ${before} → ${gateways.length}`);
    }
  } catch (e) {
    // Keep serving the previous key set. Emptying the pool because one refresh
    // failed would turn a transient blip into a full outage.
    logEvent("error", "pool", `key 刷新失败: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Usage tracking (in-memory, per-key, resets on restart)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Usage tracking (in-memory, per-key, resets on restart)
//
// Attribution is keyed by the STABLE ctx_ key string, never by round-robin
// position — pool refreshes reshuffle positions, which would otherwise make
// counts bleed between unrelated keys.
// ---------------------------------------------------------------------------

export const usageStore = {
  keys: {}, // maskedKey → { requests, promptTokens, completionTokens, totalTokens }
  models: {}, // gatewayModel → same shape (minus credits) — cache-hit diagnostics per model
  startTime: Date.now(),
};

export function ensureKeySlot(key) {
  const k = maskKey(key);
  if (!usageStore.keys[k]) {
    usageStore.keys[k] = {
      requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5m: 0, cacheWrite1h: 0,
      creditsSpent: 0, costUsd: 0,
    };
  }
  return usageStore.keys[k];
}

function ensureModelSlot(model) {
  if (!usageStore.models[model]) {
    usageStore.models[model] = {
      requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
    };
  }
  return usageStore.models[model];
}

// gatewayCostUsd reads the AUTHORITATIVE per-request cost the upstream gateway
// reports in providerMetadata.gateway.cost (a USD string, e.g. "0.000036").
// Model-agnostic — present for every provider (anthropic/openai/google/…), so
// it needs no price table. Returns undefined when absent/unparseable so the
// caller falls back to the estimate. marketCost/inferenceCost mirror `cost`.
function gatewayCostUsd(providerMetadata) {
  const raw = providerMetadata?.gateway?.cost;
  if (raw === undefined || raw === null) return undefined;
  const usd = typeof raw === "number" ? raw : parseFloat(raw);
  if (!Number.isFinite(usd) || usd < 0) return undefined;
  return usd;
}

// recordUsage attributes a request's tokens to the key that served it. It tracks
// the real market USD cost (costUsd, from the gateway — authoritative, any
// model) AND, for the existing credit-aware routing, a credit figure at the
// unchanged 1000-credits=$5 standard (creditsSpent / keyCredits). costUsd is the
// number the dashboard accumulates + persists; credits stay as-is for routing.
export function recordUsage(key, usage, model, providerMetadata) {
  const s = ensureKeySlot(key);
  s.requests++;
  s.promptTokens += usage.prompt || 0;
  s.completionTokens += usage.completion || 0;
  s.totalTokens += usage.total || 0;
  s.cacheReadTokens += usage.cacheRead || 0;
  s.cacheWriteTokens += usage.cacheWrite || 0;
  s.cacheWrite5m += usage.cacheWrite5m || 0;
  s.cacheWrite1h += usage.cacheWrite1h || 0;
  // Real USD: prefer the gateway's reported cost; else convert the price-table
  // estimate to USD so the figure is never blank for a non-gateway response.
  const realUsd = gatewayCostUsd(providerMetadata);
  const usd = realUsd !== undefined ? realUsd : estimateCreditCost(usage, model) / CREDITS_PER_DOLLAR;
  s.costUsd += usd;
  // Per-model aggregation for cache-hit diagnostics. Normalize through
  // resolveModel so every endpoint lands in one bucket (responses.mjs passes
  // the raw requested id, anthropic/gemini/openai pass the gateway id).
  const ms = ensureModelSlot(resolveModel(model || "unknown"));
  ms.requests++;
  ms.promptTokens += usage.prompt || 0;
  ms.completionTokens += usage.completion || 0;
  ms.totalTokens += usage.total || 0;
  ms.cacheReadTokens += usage.cacheRead || 0;
  ms.cacheWriteTokens += usage.cacheWrite || 0;
  ms.costUsd += usd;
  const cost = usd * CREDITS_PER_DOLLAR; // credits at the fixed standard (routing)
  s.creditsSpent += cost;
  const cr = keyCredits.get(key);
  if (cr !== undefined) {
    keyCredits.set(key, Math.max(0, cr - cost));
  }
  // Returned so the request log can show what this call actually cost. Callers
  // that only want the accounting side effect can ignore it.
  return { usd, estimated: realUsd === undefined };
}

/** Count requests across all keys (for stats). */
export function totalRequests() {
  let n = 0;
  for (const v of Object.values(usageStore.keys)) n += v.requests;
  return n;
}

// ---------------------------------------------------------------------------
// Usage push — feed the account pool's dashboard
//
// The pool owns each account's real balance + email; the relay owns runtime
// usage (requests / tokens / cache read-write / credits spent). Periodically
// push the usage snapshot so the pool can JOIN the two for its stats board.
// Keyed by MASKED key (first12…last4): the pool re-masks its own ctx_ keys the
// same way to join, so full keys never leave the relay.
// ---------------------------------------------------------------------------
export const USAGE_PUSH_SEC = parseInt(process.env.USAGE_PUSH_SEC || "60", 10);

export async function pushUsageToPool() {
  if (!_backend) return;
  const credits = keyCreditsByMask();
  const perKey = {};
  const total = {
    requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, creditsSpent: 0, costUsd: 0,
  };
  for (const [k, v] of Object.entries(usageStore.keys)) {
    perKey[k] = { ...v, ...(credits[k] !== undefined && { creditsLeft: credits[k] }) };
    total.requests += v.requests || 0;
    total.promptTokens += v.promptTokens || 0;
    total.completionTokens += v.completionTokens || 0;
    total.totalTokens += v.totalTokens || 0;
    total.cacheReadTokens += v.cacheReadTokens || 0;
    total.cacheWriteTokens += v.cacheWriteTokens || 0;
    total.creditsSpent += v.creditsSpent || 0;
    total.costUsd += v.costUsd || 0;
  }
  if (Object.keys(perKey).length === 0) return; // no traffic yet — nothing to report
  try {
    await _backend.pushUsage({ per_key: perKey, total });
  } catch (e) {
    // Usage is telemetry: losing a push costs a data point, not correctness.
    debugLog(`usage 推送失败: ${e.message}`);
  }
}

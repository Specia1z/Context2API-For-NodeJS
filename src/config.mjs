// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export const CONTEXT_API_KEYS = (process.env.CONTEXT_API_KEY || "")
  .split(/[,\n]/)
  .map((k) => k.trim())
  .filter(Boolean);

export const CONTEXT_GATEWAY_URL =
  process.env.CONTEXT_GATEWAY_URL ||
  "https://workspace.context.ai/api/inference/vercel/v1/ai";
export const RELAY_API_KEY = process.env.RELAY_API_KEY || "";
export const PORT = parseInt(process.env.PORT || "8000", 10);
export const HOST = process.env.HOST || "0.0.0.0";

// Hard ceiling (ms) on a single upstream generation. Without it, an upstream
// that hangs leaves the request Promise unresolved forever — holding the
// connection and the key's affinity binding. Combined with client-disconnect
// abort into one signal per request. 0 disables the timeout (disconnect abort
// still applies). Default 5min: longer than any real interactive turn.
export const UPSTREAM_TIMEOUT_MS = parseInt(process.env.UPSTREAM_TIMEOUT_MS || "300000", 10);

// ---------------------------------------------------------------------------
// Upstream sentinel — detect when the whole upstream account hits its spend
// limit (402 quota_for_entity_exceeded), alert by email, then probe a random
// key every PROBE_INTERVAL_SEC until a request succeeds (200) and alert again.
// ---------------------------------------------------------------------------

// Master switch. Enabled by default; set ENABLE_UPSTREAM_SENTINEL=false (also
// accepts 0/no/off) to disable. Alert email is separately controlled by SMTP
// config; probing also requires at least one key in the pool.
const envBool = (value, defaultValue = true) => {
  if (value === undefined || value === "") return defaultValue;
  return !/^(false|0|no|off)$/i.test(String(value).trim());
};
const UPSTREAM_SENTINEL_ENV =
  process.env.ENABLE_UPSTREAM_SENTINEL ?? process.env.ENABLE_UPSTREAM_SENTIN;
export const ENABLE_UPSTREAM_SENTINEL = envBool(UPSTREAM_SENTINEL_ENV, true);

// Optional startup check. Off by default because it makes one billable minimal
// upstream request on process start. When enabled, startup probes once; if the
// account-level quota cap is already hit, it sends the alert and enters the
// normal recovery-probe loop immediately.
export const ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK = envBool(
  process.env.ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK ??
    process.env.UPSTREAM_SENTINEL_STARTUP_CHECK,
  false
);

// How often (seconds) to probe a random key while the upstream is in the
// quota-exceeded state. Default 60s, per the requirement.
export const PROBE_INTERVAL_SEC = parseInt(process.env.PROBE_INTERVAL_SEC || "60", 10);

// The model a probe request targets. Cheapest/fastest available; the gateway
// bills it, so we keep maxTokens tiny. Override if this model id isn't served.
export const PROBE_MODEL = process.env.PROBE_MODEL || "anthropic/claude-haiku-4.5";

// SMTP / alert email. When SMTP_HOST + ALERT_TO are set, sentinel alerts fire.
export const SMTP_HOST = process.env.SMTP_HOST || "";
export const SMTP_PORT = parseInt(process.env.SMTP_PORT || "587", 10);
// "true" forces implicit TLS (port 465). Default: secure only on 465.
export const SMTP_SECURE = process.env.SMTP_SECURE
  ? process.env.SMTP_SECURE === "true"
  : SMTP_PORT === 465;
export const SMTP_USER = process.env.SMTP_USER || "";
export const SMTP_PASS = process.env.SMTP_PASS || "";
// From defaults to the auth user when omitted.
export const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;
// Comma/space/newline-separated recipient list.
export const ALERT_TO = (process.env.ALERT_TO || "")
  .split(/[,\n\s]+/)
  .map((s) => s.trim())
  .filter(Boolean);

// True when enough is configured to actually send mail.
export const MAIL_CONFIGURED = !!(SMTP_HOST && SMTP_FROM && ALERT_TO.length);

// Webhook alerting. Optional second notification channel for the upstream
// sentinel. Supported types:
//   message_pusher: POST JSON {title, message} to ALERT_WEBHOOK_URL
//   serverchan:     POST JSON {title, desp, short, noip} to Server酱
const normalizeWebhookType = (type) => {
  const t = String(type || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!t) return "";
  if (["message_pusher", "messagepusher", "pusher"].includes(t)) return "message_pusher";
  if (["serverchan", "server_chan", "server酱", "sct", "server_turbo"].includes(t)) return "serverchan";
  return t;
};
export const ALERT_WEBHOOK_TYPE = normalizeWebhookType(process.env.ALERT_WEBHOOK_TYPE);
export const ALERT_WEBHOOK_URL =
  process.env.ALERT_WEBHOOK_URL || process.env.MESSAGE_PUSHER_WEBHOOK_URL || "";
export const SERVERCHAN_SENDKEY = process.env.SERVERCHAN_SENDKEY || process.env.SERVER_CHAN_SENDKEY || "";
export const SERVERCHAN_NOIP = process.env.SERVERCHAN_NOIP || "1";
export const ALERT_WEBHOOK_CONFIGURED =
  (ALERT_WEBHOOK_TYPE === "message_pusher" && !!ALERT_WEBHOOK_URL) ||
  (ALERT_WEBHOOK_TYPE === "serverchan" && !!(ALERT_WEBHOOK_URL || SERVERCHAN_SENDKEY));
export const ALERT_CONFIGURED = MAIL_CONFIGURED || ALERT_WEBHOOK_CONFIGURED;

// Prompt caching (Anthropic ephemeral cache). On by default — the gateway honours
// providerOptions.anthropic.cacheControl, caching the system prompt + history so
// repeated turns read from cache (~0.1x cost) instead of re-billing every token.
// Set ENABLE_PROMPT_CACHE=false to disable.
export const ENABLE_PROMPT_CACHE = process.env.ENABLE_PROMPT_CACHE !== "false";

// Session affinity — bind a session to the same API key across turns so the
// per-key prompt cache keeps hitting. Off → every request round-robins. TTL is
// how long a binding survives idle; cap bounds memory from abandoned sessions.
// Default 1h: longer than any cache TTL on purpose — the binding also carries
// credit-aware placement (richest-key choice), which stays valid after the
// cache expires; unpinning early would just re-roll the key for no gain.
export const ENABLE_SESSION_AFFINITY = process.env.ENABLE_SESSION_AFFINITY !== "false";
export const AFFINITY_TTL_MS = parseInt(process.env.AFFINITY_TTL_MS || "3600000", 10);
export const AFFINITY_MAX_ENTRIES = parseInt(process.env.AFFINITY_MAX_ENTRIES || "10000", 10);

// ── Long-context safeguards ────────────────────────────────────────────────
// At extreme context lengths the upstream model loses turn discipline and may
// hallucinate / continue a fake user turn. Two mitigations, both opt-out:
//   1. Warn (log) once input tokens cross CONTEXT_WARN_TOKENS — a nudge to /compact.
//   2. Inject turn-boundary stop sequences so the model halts before emitting a
//      fabricated "Human:/User:/用户:" turn. Free-form continuations without a
//      marker can't be caught this way — only the standard role markers.
export const CONTEXT_WARN_TOKENS = parseInt(process.env.CONTEXT_WARN_TOKENS || "400000", 10);
export const ENABLE_TURN_GUARD = process.env.ENABLE_TURN_GUARD !== "false";
export const TURN_GUARD_STOPS = ["\n\nHuman:", "\n\nUser:", "\n\n用户:", "\n\n用户："];

// Anthropic (and Anthropic-compatible upstreams like z.ai/GLM) cap stop_sequences
// at 4 — a 5th element 400s the whole request. Claude Code routed to a non-Claude
// model would otherwise break once turn-guard stops are merged with the client's.
export const MAX_STOP_SEQUENCES = 4;

// mergeStopSequences combines the client's stop sequences with turn-guard markers,
// dedupes, and caps at MAX_STOP_SEQUENCES. Client stops take priority (kept first)
// so user intent is never dropped; turn-guard markers fill the remaining slots.
export function mergeStopSequences(userStops, includeGuard) {
  const user = (Array.isArray(userStops) ? userStops : userStops ? [userStops] : []).filter(Boolean);
  const guard = includeGuard ? TURN_GUARD_STOPS : [];
  const merged = [];
  for (const s of [...user, ...guard]) {
    if (!merged.includes(s)) merged.push(s);
    if (merged.length >= MAX_STOP_SEQUENCES) break;
  }
  return merged;
}


// ---------------------------------------------------------------------------
// Prompt caching
//
// Three strategies, selectable at runtime from the WebUI (persisted in the pool
// DB; .env supplies the boot default):
//
//   manual — the relay places its own cache_control breakpoints (see
//            withCacheBreakpoints). Default, and the right choice for the
//            account-pool topology: keys are one-account-per-workspace, so
//            caches are per-key and a key switch always cold-writes. Explicit
//            breakpoints keep that cost predictable and attributable.
//   auto   — hand the decision to the upstream gateway via
//            providerOptions.gateway.caching='auto'. The gateway inserts
//            breakpoints itself (last message + the one before the last user
//            message). Best for a stable single-key deployment with long
//            conversations.
//   off    — no caching at all. Correct only for strictly one-shot traffic,
//            where the cache-write premium never earns back a read.
//
// Verified against the live Context.ai gateway before this was built — all
// three behave as described, and the two findings that are NOT in Vercel's
// docs are recorded on CACHE_TTL_LABEL / gatewayCacheOptions below.
// ---------------------------------------------------------------------------

/** @type {"manual"|"auto"|"off"} */
const CACHE_MODE_DEFAULT = (() => {
  const raw = (process.env.CACHE_MODE || "").trim().toLowerCase();
  if (raw === "auto" || raw === "off" || raw === "manual") return raw;
  // Back-compat: ENABLE_PROMPT_CACHE=false predates CACHE_MODE and must keep
  // meaning "no caching" for anyone who set it.
  return ENABLE_PROMPT_CACHE ? "manual" : "off";
})();

// Cache TTL in raw seconds (maps to AI SDK v7 cacheControl.ttl). 300=5m, 3600=1h.
// Both default to 5m: with per-account-per-workspace keys, a sticky-session key
// switch always cold-writes the prefix into a different workspace's cache, and a
// 1h write costs 2x base vs 5m's 1.25x. Since the 1h survival can't be reused
// across workspaces anyway, 5m makes every (unavoidable) cold write ~37% cheaper
// with no hit-rate loss for sub-5min interactive turns. Set CACHE_TTL_STABLE=3600
// only if your sessions genuinely idle >5min on a STABLE single-workspace key.
export const CACHE_TTL_STABLE = parseInt(process.env.CACHE_TTL_STABLE || "300", 10);
export const CACHE_TTL_TAIL = parseInt(process.env.CACHE_TTL_TAIL || "300", 10);

// Upstream wants the Anthropic-native "5m"/"1h" strings, not raw seconds.
const ttlLabel = (sec) => (sec >= 3600 ? "1h" : "5m");
const cacheOpts = (sec) => ({ anthropic: { cacheControl: { type: "ephemeral", ttl: ttlLabel(sec) } } });

// Live cache settings. Mutable so the WebUI can change strategy without a
// restart; seeded from .env and overridden by the persisted DB value at boot.
const _cache = {
  mode: CACHE_MODE_DEFAULT,
  ttlStable: CACHE_TTL_STABLE,
  ttlTail: CACHE_TTL_TAIL,
  // TTL for `auto` mode. Separate from the manual TTLs because it is a single
  // value applied by the gateway to every breakpoint it inserts, not a
  // per-breakpoint choice we control.
  autoTtl: ttlLabel(parseInt(process.env.CACHE_TTL_AUTO || "300", 10)),
};

/** Current cache settings (read-only snapshot for status endpoints / UI). */
export function getCacheSettings() {
  return { ..._cache };
}

/**
 * Apply a partial cache-settings patch. Unknown/invalid values are ignored
 * rather than rejected: this is called from a UI form, and a bad field must not
 * be able to wedge caching into an unusable state.
 * @returns the resulting settings.
 */
export function setCacheSettings(patch = {}) {
  if (patch.mode === "manual" || patch.mode === "auto" || patch.mode === "off") {
    _cache.mode = patch.mode;
  }
  for (const k of ["ttlStable", "ttlTail"]) {
    const n = Number(patch[k]);
    // Anthropic offers exactly two lifetimes; anything else is meaningless.
    if (n === 300 || n === 3600) _cache[k] = n;
  }
  if (patch.autoTtl === "5m" || patch.autoTtl === "1h") _cache.autoTtl = patch.autoTtl;
  return getCacheSettings();
}

/** True when the relay places its own breakpoints (mode=manual). */
export function manualCacheEnabled() {
  return _cache.mode === "manual";
}

/**
 * providerOptions.gateway for the current mode, or undefined when there is
 * nothing to send.
 *
 * Two behaviours here are NOT documented by Vercel and were established by
 * probing the live gateway — do not "correct" them from the docs alone:
 *
 *   1. The TTL field is `cacheTtl` (camelCase). Vercel documents `cache_ttl`
 *      (snake_case) for the Responses API; sent that way through this gateway
 *      it is silently IGNORED and the entry falls back to 5m. Confirmed by the
 *      usage split: cache_ttl:'1h' → ephemeral_5m_input_tokens, whereas
 *      cacheTtl:'1h' → ephemeral_1h_input_tokens.
 *   2. An unsupported TTL value is dropped SILENTLY. The docs promise an
 *      `unsupported` warning in provider_metadata.gateway.warnings; probing
 *      cacheTtl:'9h' returned no warning at all, just a 5m entry. So the UI
 *      must constrain the value up front — there is no runtime signal to
 *      surface if it doesn't.
 *
 * `cacheTtl` only takes effect alongside caching:'auto' (verified: sent alone
 * it produces no cache entry at all), so both are emitted together or not.
 */
export function gatewayCacheOptions() {
  if (_cache.mode !== "auto") return undefined;
  return { gateway: { caching: "auto", cacheTtl: _cache.autoTtl } };
}

// Doubles as the "manual caching on?" flag and the TAIL breakpoint options.
// Kept as getters so a runtime mode change takes effect on the next request.
function tailOptions() {
  return manualCacheEnabled() ? cacheOpts(_cache.ttlTail) : undefined;
}
function stableOptions() {
  return manualCacheEnabled() ? cacheOpts(_cache.ttlStable) : undefined;
}

/**
 * Incremental prompt-cache breakpoints (AI SDK v7). Fold `system` into a cached
 * system ModelMessage (stable prefix -> 1h breakpoint) and mark the last block of
 * the conversation (growing tail -> 5m). Two breakpoints, under Anthropic's max 4.
 * Returns the messages to send; caller omits top-level `system`. Idempotent.
 */
export function withCacheBreakpoints(system, aiMessages) {
  const stable = stableOptions();
  const tail = tailOptions();
  const messages = [];
  if (system) messages.push({ role: "system", content: system, providerOptions: stable });
  messages.push(...aiMessages);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "system") continue;
    if (typeof m.content === "string") {
      if (m.content.length === 0) break;
      m.content = [{ type: "text", text: m.content, providerOptions: tail }];
    } else if (Array.isArray(m.content) && m.content.length > 0) {
      const part = m.content[m.content.length - 1];
      part.providerOptions = { ...(part.providerOptions || {}), ...tail };
    }
    break;
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Available models
// ---------------------------------------------------------------------------

// Hardcoded fallback — used until the live catalog is pulled from the gateway
// (and if every key fails to reach /config). Kept small/representative.
export const FALLBACK_MODELS = [
  { id: "deepseek/deepseek-v4-pro",       object: "model", created: 1745376000, owned_by: "deepseek" },
  { id: "deepseek/deepseek-v4-flash",     object: "model", created: 1745376000, owned_by: "deepseek" },
  { id: "anthropic/claude-opus-4.8",      object: "model", created: 1747440000, owned_by: "anthropic" },
  { id: "anthropic/claude-sonnet-4.6",    object: "model", created: 1739750400, owned_by: "anthropic" },
  { id: "anthropic/claude-haiku-4.5",     object: "model", created: 1758998400, owned_by: "anthropic" },
  { id: "openai/gpt-5.5",                 object: "model", created: 1745452800, owned_by: "openai" },
  { id: "moonshotai/kimi-k2.6",           object: "model", created: 1745107200, owned_by: "moonshotai" },
  { id: "zai/glm-5.2",                    object: "model", created: 1748476800, owned_by: "zai" },
  { id: "google/gemini-3.1-pro-preview",  object: "model", created: 1739923200, owned_by: "google" },
];

// Live model catalog, refreshed from the gateway at startup + on an interval.
// Starts as the fallback so /v1/models is never empty.
let _models = FALLBACK_MODELS;
let _modelsLive = false; // true once a successful upstream pull has replaced the fallback
let _bareIndex = null;   // lazy cache: bare model name → "provider/model" (from _models)

/** Current model list (live if pulled, else the hardcoded fallback). */
export function getModels() {
  return _models;
}

// bareToFull maps a bare model name (no provider prefix) to its full gateway id
// using the live catalog, e.g. "gemini-2.5-pro" → "google/gemini-2.5-pro". Upstream
// bare names are unique across providers, so this is unambiguous. Returns null when
// the name isn't in the catalog. The index is rebuilt after each setModels().
export function bareToFull(name) {
  if (!_bareIndex) {
    _bareIndex = new Map();
    for (const m of _models) {
      const id = m?.id;
      if (typeof id === "string" && id.includes("/")) {
        const bare = id.slice(id.indexOf("/") + 1);
        if (!_bareIndex.has(bare)) _bareIndex.set(bare, id);
      }
    }
  }
  return _bareIndex.get(name) || null;
}

/** Whether the catalog reflects a live upstream pull (vs. the fallback). */
export function modelsAreLive() {
  return _modelsLive;
}

/** Replace the live model list (called after a successful upstream pull). */
export function setModels(models) {
  if (Array.isArray(models) && models.length) {
    _models = models;
    _modelsLive = true;
    _bareIndex = null; // invalidate the bare-name index; rebuilt on next lookup
  }
}

// Back-compat alias: existing code imports AVAILABLE_MODELS for /health counts.
// It now reflects the fallback length; use getModels() for the live list.
export const AVAILABLE_MODELS = FALLBACK_MODELS;

// ---------------------------------------------------------------------------
// Claude Code model ID → gateway model ID mapping
// ---------------------------------------------------------------------------

export const CLAUDE_TO_GATEWAY = {
  // Claude Opus 4.x
  "claude-opus-4-20250514":         "anthropic/claude-opus-4.8",
  "claude-opus-4-8-20250514":       "anthropic/claude-opus-4.8",
  "claude-opus-4-20250514-v2":      "anthropic/claude-opus-4.8",
  // Claude Sonnet 4.x
  "claude-sonnet-4-20250514":       "anthropic/claude-sonnet-4.6",
  "claude-sonnet-4-6-20250514":     "anthropic/claude-sonnet-4.6",
  "claude-sonnet-4-20250514-v2":    "anthropic/claude-sonnet-4.6",
  // Claude Haiku
  "claude-haiku-4-5-20250514":      "anthropic/claude-haiku-4.5",
  "claude-haiku-4-5-20250514-v2":   "anthropic/claude-haiku-4.5",
};

/** Resolve a Claude Code model ID to a gateway model ID. Falls back to the original. */
export function resolveModel(modelId) {
  if (!modelId) return CLAUDE_TO_GATEWAY["claude-sonnet-4-20250514"];
  // 1) Explicit operator overrides (curated table). Wins over everything.
  if (CLAUDE_TO_GATEWAY[modelId]) return CLAUDE_TO_GATEWAY[modelId];
  // 2) Already provider-qualified (anthropic/…, google/…) → passthrough.
  if (modelId.includes("/")) return modelId;
  // 3) Bare name exact match in the live catalog: gemini-2.5-pro, gpt-5.5,
  //    glm-5.2, claude-opus-4.8, … → their full provider/model id.
  const exact = bareToFull(modelId);
  if (exact) return exact;
  // 4) Claude Code dated ID (claude-sonnet-4-5-20250929): strip the date and turn
  //    the version dashes into dots, then match the catalog. Exact upstream version
  //    when it exists; otherwise fall back to the latest of that family (opus/
  //    sonnet/haiku) so new/unknown dated IDs still route to a working model.
  if (/^claude[-.]/i.test(modelId)) {
    const norm = normalizeClaudeDated(modelId);
    const m = bareToFull(norm);
    if (m) return m;
    const fam = claudeFallback(modelId);
    if (fam) return fam;
    return "anthropic/" + norm; // cold-start fallback (catalog not loaded yet)
  }
  // 5) Anything else → passthrough.
  return modelId;
}

// normalizeClaudeDated turns a dated Anthropic ID into its gateway version form:
// strip a trailing -YYYYMMDD date, then collapse a dash between two digits into a
// dot. "claude-sonnet-4-5-20250929" → "claude-sonnet-4.5".
function normalizeClaudeDated(id) {
  return id.replace(/-\d{6,8}$/, "").replace(/(\d)-(\d)/g, "$1.$2");
}

// claudeFallback picks a gateway model for a dated Claude ID whose exact version
// isn't upstream. It prefers the operator's curated stable version from
// CLAUDE_TO_GATEWAY (opus→4.8, sonnet→4.6, haiku→4.5) when that's still in the
// catalog — so an old ID like claude-3-5-sonnet-* lands on the stable Sonnet
// (4.6), NOT the newest preview (5). Only if the curated default is gone does it
// fall to the highest available version of that family.
function claudeFallback(id) {
  const fam = /opus/i.test(id) ? "opus" : /sonnet/i.test(id) ? "sonnet" : /haiku/i.test(id) ? "haiku" : null;
  if (!fam) return null;
  const catalog = _models
    .map((m) => m?.id)
    .filter((g) => typeof g === "string" && g.startsWith("anthropic/") && g.includes(fam));
  // 1) operator's preferred (stable) version, if still upstream
  for (const gid of Object.values(CLAUDE_TO_GATEWAY)) {
    if (gid.includes(fam) && catalog.includes(gid)) return gid;
  }
  // 2) else the highest available version of the family
  let best = null, bestV = -1;
  for (const gid of catalog) {
    const mt = gid.match(/(\d+(?:\.\d+)?)/);
    const v = mt ? parseFloat(mt[1]) : 0;
    if (v > bestV) { bestV = v; best = gid; }
  }
  return best;
}

/** Return the Claude-facing model ID for responses (reverse mapping, best-effort). */
export function toClaudeModel(gatewayModel) {
  for (const [claudeId, gwId] of Object.entries(CLAUDE_TO_GATEWAY)) {
    if (gwId === gatewayModel) return claudeId;
  }
  return gatewayModel;
}

// Models that reject the legacy `thinking.type: "enabled"` (fixed budget) shape
// and require `thinking.type: "adaptive"` instead. Anthropic moved opus-4.7+ and
// the entire 5-series (fable-5 / mythos-5 / sonnet-5 / opus-5 …) to adaptive-only
// + output_config.effort; opus-4.6 / sonnet-4.6 / haiku-4.5 still accept enabled.
// Claude Code always sends `enabled`, so the gateway MUST down-convert per model
// or the upstream 400s the whole (thinking) request. Matches gateway ids like
// "anthropic/claude-opus-4.8" and "anthropic/claude-sonnet-5".
//   - claude-opus-4\.[7-9]      → opus 4.7 / 4.8 (and a future 4.9)
//   - claude-[a-z]+-[5-9](\.N)? → any 5-through-9-series Anthropic family
//
// The two shapes are MUTUALLY EXCLUSIVE upstream — verified per model:
//   model                adaptive   enabled
//   claude-sonnet-4.6      ok         ok
//   claude-haiku-4.5      400         ok
//   claude-opus-4.8        ok        400
//   claude-opus-5          ok        400
// so the conversion has to run in BOTH directions, not just enabled→adaptive.
const ADAPTIVE_ONLY_THINKING = /claude-(?:opus-4\.[7-9]|[a-z]+-[5-9](?:\.\d+)?)/i;

/** Budget used when down-converting an `adaptive` request to `enabled`, which
 * requires a concrete number. Matches Anthropic's own documented minimum. */
const DEFAULT_THINKING_BUDGET = 1024;

/**
 * Map a client `thinking` request to provider options the target model accepts.
 *   body.thinking: { type:"enabled", budget_tokens } | { type:"adaptive" }
 * Returns the AI SDK anthropic.thinking value, or null when thinking is off.
 *
 * Converts in both directions, because sending the wrong shape is a hard 400
 * that kills the whole request (not a degraded response):
 *   · adaptive-only model + `enabled`  → adaptive (budget dropped; the model
 *     sizes its own thinking)
 *   · budget-only model  + `adaptive`  → enabled with a default budget, since
 *     adaptive carries no budget to carry over
 *
 * Note on `display: "summarized"`: opus-4.7/4.8 default to "omitted" and return
 * an empty thinking block (signature only) while still billing thinking tokens.
 * "summarized" is set to ask for visible reasoning — it works on opus-5 and the
 * 5-series, but opus-4.8 returns empty text regardless (verified over 5 runs).
 * That is upstream behaviour we surface as-is; see the warning in anthropic.mjs.
 */
export function resolveThinking(bodyThinking, gatewayModel) {
  if (!bodyThinking?.type) return null;
  const adaptiveOnly = ADAPTIVE_ONLY_THINKING.test(gatewayModel || "");

  if (bodyThinking.type === "adaptive") {
    if (adaptiveOnly) return { type: "adaptive", display: "summarized" };
    // Budget-only model: `adaptive` would 400. Fall back to a fixed budget.
    return { type: "enabled", budgetTokens: DEFAULT_THINKING_BUDGET };
  }
  if (bodyThinking.type === "enabled") {
    if (adaptiveOnly) return { type: "adaptive", display: "summarized" };
    return { type: "enabled", budgetTokens: bodyThinking.budget_tokens || DEFAULT_THINKING_BUDGET };
  }
  return null;
}

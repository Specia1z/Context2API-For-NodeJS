import crypto from "node:crypto";
import { RELAY_API_KEY, UPSTREAM_TIMEOUT_MS } from "./config.mjs";

// ---------------------------------------------------------------------------
// Request lifecycle — abort the upstream call when the client goes away, and
// cap it with an overall timeout.
// ---------------------------------------------------------------------------

// abortSignalForRequest returns a signal to hand the AI SDK (generateText/
// streamText abortSignal), plus a cleanup() the handler MUST call in a finally.
// The signal aborts when either:
//   · the client disconnects mid-flight (res 'close' before we finished), or
//   · UPSTREAM_TIMEOUT_MS elapses (upstream hung).
// Aborting cancels the underlying fetch to the gateway, so the upstream stops
// generating — no more output tokens billed for a response nobody's reading.
//
// res 'close' also fires on a NORMAL end, so we gate on !res.writableEnded to
// tell "client bailed" from "we finished". cleanup() removes the listener (and
// clears the timer) so long-lived servers don't leak handlers per request.
export function abortSignalForRequest(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", onClose);

  let timer = null;
  if (UPSTREAM_TIMEOUT_MS > 0) {
    timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    cleanup() {
      res.off("close", onClose);
      if (timer) clearTimeout(timer);
    },
  };
}

// isAbortError distinguishes an aborted/timed-out upstream call (client left or
// our timeout fired) from a genuine upstream failure. Callers use it to skip
// retrying and skip writing to a socket the client already closed.
export function isAbortError(e) {
  const name = e?.name;
  return name === "AbortError" || name === "ResponseAborted" || name === "TimeoutError";
}

/**
 * Extract a stable session id from request headers for key affinity.
 *   x-claude-code-session-id (Claude Code) · session_id (Codex) · x-session-id ·
 *   then a (ip+ua) hash fallback. Returns null when nothing identifies the caller.
 */
export function getSessionId(req) {
  const cc = req.headers["x-claude-code-session-id"];
  if (cc && typeof cc === "string" && cc.trim()) return `cc:${cc.trim()}`;
  const cx = req.headers["session_id"];
  if (cx && typeof cx === "string" && cx.trim()) return `codex:${cx.trim()}`;
  const gx = req.headers["x-session-id"];
  if (gx && typeof gx === "string" && gx.trim()) return `s:${gx.trim()}`;
  const ip = req.ip || req.socket?.remoteAddress || "";
  const ua = req.headers["user-agent"] || "";
  if (ip && ua) return `fp:${crypto.createHash("sha256").update(`${ip}|${ua}`).digest("hex").slice(0, 16)}`;
  return null;
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

/** Constant-time string compare; false on any length/format mismatch. Avoids
 * leaking key length/prefix via response-time differences on `===`. */
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** Checks Authorization: Bearer OR x-api-key header against RELAY_API_KEY. */
export function authMiddleware(req, res, next) {
  if (!RELAY_API_KEY) return next();

  // Anthropic-style: x-api-key header
  if (safeEqual(req.headers["x-api-key"], RELAY_API_KEY)) return next();

  // OpenAI-style: Authorization: Bearer
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ") && safeEqual(header.slice("Bearer ".length), RELAY_API_KEY)) {
    return next();
  }

  return res.status(401).json({
    error: { type: "authentication_error", message: "Invalid API key" },
  });
}

// SSE keep-alive for the pre-first-byte wait.
//
// The stream handlers defer writeHead until the first upstream token so a
// pre-first-byte upstream failure can still fail over to another key. But a slow
// upstream (heavy reasoning) can take longer than an intermediary's idle timeout
// to produce that first token — notably Cloudflare's free plan, which aborts
// (524) if the origin sends no bytes within 100s. This starts a timer: after a
// short grace period (long enough that fast key-level errors, e.g. 402, still
// fail over), it calls onBeat() once and then every intervalMs until stopped —
// onBeat commits the response and emits a protocol-appropriate keep-alive byte
// (an SSE comment, or an Anthropic ping). Returns a stop() to cancel; call it
// once real data starts flowing and in every stream-exit path (idempotent).
export function startSseKeepAlive(res, onBeat, { graceMs = 5000, intervalMs = 15000 } = {}) {
  let stopped = false;
  let interval = null;
  const beat = () => {
    if (stopped || res.writableEnded || res.destroyed) return;
    try { onBeat(); } catch { stop(); }
  };
  const grace = setTimeout(() => {
    if (stopped) return;
    beat();
    interval = setInterval(beat, intervalMs);
  }, graceMs);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(grace);
    if (interval) clearInterval(interval);
  }
  return stop;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

export function err(status, message) {
  return {
    error: { message, type: status >= 500 ? "server_error" : "invalid_request_error", code: status },
  };
}

/**
 * Dig the real status code / message / code out of an AI SDK gateway error.
 *
 * The gateway wraps upstream failures (402 credits_exhausted, 429 rate limit,
 * 400 validation, …) in GatewayResponseError / APICallError. The useful payload
 * can live in several places and `error` may be a string ("credits_exhausted")
 * or an object ({message, type}). Without this, every upstream failure collapses
 * into a generic 500 "Invalid error response format", hiding the real cause.
 *
 * @returns {{ status: number, message: string, code: string|undefined }}
 */
export function extractUpstreamError(e) {
  const status =
    e?.statusCode || e?.cause?.statusCode || e?.response?.statusCode || e?.data?.statusCode || 500;

  let message;
  let code;

  // Prefer a structured payload (cause.data is where the gateway puts it).
  const data = e?.cause?.data || e?.data || e?.response;
  if (data && typeof data === "object") {
    if (typeof data.error === "string") {
      code = data.error;                    // e.g. "credits_exhausted"
      message = data.message || data.error;
    } else if (data.error && typeof data.error === "object") {
      message = data.error.message || data.message;
      code = data.error.code || data.error.type;
    } else if (data.message) {
      message = data.message;
    }
  }

  // Fall back to parsing the raw response body.
  if (!message) {
    const bodyStr = e?.cause?.responseBody || e?.responseBody;
    if (typeof bodyStr === "string" && bodyStr) {
      try {
        const parsed = JSON.parse(bodyStr);
        if (typeof parsed.error === "string") {
          code = code || parsed.error;
          message = parsed.message || parsed.error;
        } else if (parsed.error && typeof parsed.error === "object") {
          message = parsed.error.message || parsed.message;
          code = code || parsed.error.code || parsed.error.type;
        } else if (parsed.message) {
          message = parsed.message;
        }
      } catch {
        message = bodyStr.slice(0, 500);
      }
    }
  }

  if (!message) message = e?.message || "Upstream gateway error";
  return { status, message, code };
}

// clientErrorMessage maps an upstream error to a neutral, branded English
// message for the END USER, hiding provider-specific wording (e.g. the upstream
// "No credits remaining. Please upgrade or purchase a top-up." would reveal this
// is a reseller). The raw upstream message is still logged server-side for ops;
// only what's sent to the client is sanitized here.
//   - billing / quota / credit exhaustion → neutral "quota" message
//   - auth / permission / rate-limit / server → category-appropriate text
//   - genuine 400 request-validation errors pass through (the client needs the
//     detail to fix its own request, and these don't leak upstream identity)
const CREDIT_CODE_RE = /credit|quota|insufficient|balance|exhaust|top.?up|billing|payment/i;
export function clientErrorMessage(status, code, rawMessage) {
  const codeStr = String(code || "");
  const isCredit =
    status === 402 || CREDIT_CODE_RE.test(codeStr) || CREDIT_CODE_RE.test(String(rawMessage || ""));
  if (isCredit) return "Insufficient quota. Please contact the administrator.";
  switch (status) {
    case 401: return "Authentication failed. Check your API key.";
    case 403: return "Access denied.";
    case 404: return "The requested model or resource was not found.";
    case 413: return "Request too large.";
    case 429: return "Rate limit exceeded. Please slow down and try again.";
    case 529: return "Service is temporarily overloaded. Please try again later.";
  }
  // Pass through client-side request-validation errors; mask everything else
  // (5xx and unexpected) behind a generic message so no upstream text leaks.
  if (status === 400) return rawMessage || "Invalid request.";
  if (status >= 500) return "Upstream service error. Please try again later.";
  return rawMessage || "Request failed.";
}

/** Map an HTTP status to an Anthropic error `type`. */
export function anthropicErrorType(status) {
  switch (status) {
    case 400: return "invalid_request_error";
    case 401: return "authentication_error";
    case 402: return "billing_error";
    case 403: return "permission_error";
    case 404: return "not_found_error";
    case 413: return "request_too_large";
    case 429: return "rate_limit_error";
    case 529: return "overloaded_error";
    default: return status >= 500 ? "api_error" : "invalid_request_error";
  }
}

/** Map an HTTP status to an OpenAI error `type`. */
export function openaiErrorType(status) {
  switch (status) {
    case 400: return "invalid_request_error";
    case 401: return "authentication_error";
    case 402: return "insufficient_quota";
    case 403: return "permission_error";
    case 404: return "not_found_error";
    case 429: return "rate_limit_exceeded";
    default: return status >= 500 ? "server_error" : "invalid_request_error";
  }
}

export function randomId() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 24 }, () => chars[Math.floor(Math.random() * 36)]).join("");
}

export function randomChatId() {
  return `chatcmpl-${randomId()}`;
}

export function randomMsgId() {
  return `msg_${randomId()}`;
}

// Normalize a tool-call id to Anthropic's `toolu_` convention. The AI SDK
// surfaces upstream tool-call ids verbatim, so an Anthropic upstream yields
// `toolu_...` but a non-Anthropic gateway model (GPT/glm/etc.) yields `call_...`
// or a bare id. Claude Code, talking the native Anthropic protocol over
// /v1/messages, expects tool_use ids to look like `toolu_...`; a missing prefix
// breaks its tool-result pairing. Force the prefix on the way out — the id is
// opaque, and Claude Code echoes whatever we emit back as the tool_use_id, so
// this stays self-consistent across the round-trip.
export function toAnthropicToolId(id) {
  if (!id) return `toolu_${randomId()}`;
  return id.startsWith("toolu_") ? id : `toolu_${id}`;
}

// Salvage tool calls a model leaked as TEXT instead of structured tool calls.
//
// Anthropic models express tool use internally with an XML-ish syntax. Normally
// the gateway parses that into structured tool calls, but a model occasionally
// emits the raw markup into a text block instead — the call never runs and
// Claude Code just sees angle-bracket text. The leaked form varies: the invoke
// tag may carry the `antml:` namespace prefix or drop it, and a parameter block
// holds each argument. We scan the text for these blocks and reconstruct the
// equivalent structured tool calls.
//
// SAFETY: the caller MUST only invoke this when the model produced NO real tool
// calls this turn AND the request actually offered tools. When a model
// deliberately *shows* the markup as an example it also emits a genuine tool
// call alongside it, so gating on "no real calls" avoids turning illustrative
// text into a phantom execution. `knownToolNames` further restricts salvage to
// tools the request defined, so prose that merely mentions a tag is ignored.
//
// @returns {{ calls: Array<{name:string,input:object}>, cleanedText:string }}
//          calls is empty when nothing parseable is found (cleanedText === input).
export function salvageLeakedToolCalls(text, knownToolNames) {
  if (!text || !knownToolNames || knownToolNames.size === 0) {
    return { calls: [], cleanedText: text || "" };
  }
  const known = knownToolNames instanceof Set ? knownToolNames : new Set(knownToolNames);
  const calls = [];
  // Match an invoke block (namespaced or bare) and capture its name + body.
  const invokeRe = /<\s*(?:antml:)?invoke\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\s*\/\s*(?:antml:)?invoke\s*>/gi;
  const paramRe = /<\s*(?:antml:)?parameter\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\s*\/\s*(?:antml:)?parameter\s*>/gi;
  const matchedSpans = [];
  let m;
  while ((m = invokeRe.exec(text)) !== null) {
    const name = m[1];
    if (!known.has(name)) continue; // only salvage tools the request defined
    const body = m[2] || "";
    const input = {};
    let p;
    paramRe.lastIndex = 0;
    while ((p = paramRe.exec(body)) !== null) {
      const raw = (p[2] || "").trim();
      // Coerce JSON-looking values (numbers, booleans, objects, arrays); keep
      // everything else as a string, matching how the real tool input arrives.
      let val = raw;
      if (/^-?\d+(\.\d+)?$/.test(raw)) val = Number(raw);
      else if (raw === "true" || raw === "false") val = raw === "true";
      else if (/^[[{]/.test(raw)) { try { val = JSON.parse(raw); } catch { val = raw; } }
      input[p[1]] = val;
    }
    calls.push({ name, input });
    matchedSpans.push([m.index, m.index + m[0].length]);
  }
  if (calls.length === 0) return { calls: [], cleanedText: text };
  // Strip the salvaged markup from the visible text (back-to-front to keep
  // indices valid), so the user doesn't see both the call and its raw tags.
  let cleaned = text;
  for (let i = matchedSpans.length - 1; i >= 0; i--) {
    const [s, e] = matchedSpans[i];
    cleaned = cleaned.slice(0, s) + cleaned.slice(e);
  }
  return { calls, cleanedText: cleaned.trim() };
}

// Streaming guard for the salvage above. Given the not-yet-flushed text tail,
// return the index of the earliest `<` that could begin a leaked tool-use tag
// (a full or still-being-typed `<invoke`/`<parameter`/`<function_calls`, with
// or without the `antml:` namespace), or -1 if none. The streaming handler
// flushes everything before that index immediately and holds the rest until it
// either completes into a tag (salvaged at stream end) or proves to be ordinary
// text (flushed then). This keeps latency impact to the trailing few chars in
// the normal no-leak case — only a genuine tag start is ever held back.
export function firstGuardedTagIndex(text) {
  if (!text) return -1;
  const ns = "a" + "ntml:"; // the Anthropic tool namespace (built to dodge prompt processing)
  const names = ["invoke", "parameter", "function_calls"];
  const cands = [];
  for (const n of names) { cands.push("<" + n, "<" + ns + n); }
  const lower = text.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] !== "<") continue;
    const rest = lower.slice(i);
    for (const c of cands) {
      // Viable when `rest` is a prefix of a tag (still arriving) or already
      // contains a full tag name. Either way, hold from here.
      if (c.startsWith(rest) || rest.startsWith(c)) return i;
    }
  }
  return -1;
}

// num coerces a usage field to a non-negative finite number. Usage fields are
// `number | undefined` and a partial upstream can send null/NaN/objects.
function num(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Extract token counts from an AI SDK usage object into the relay's internal
 * shape, which every protocol handler renders from.
 *
 * The Context gateway does NOT return the stock AI SDK usage object. Verified
 * against the live upstream, it sends a nested form plus a raw provider mirror:
 *
 *   inputTokens:  { total, noCache, cacheRead, cacheWrite }
 *   outputTokens: { total }
 *   raw: { input_tokens, output_tokens, cache_read_input_tokens,
 *          cache_creation_input_tokens, cache_creation: { ephemeral_5m…, … } }
 *
 * The SDK itself doesn't understand this either — `totalUsage` comes back as
 * the string "0[object Object]" — so `totalTokens` is absent and the total has
 * to be summed locally.
 *
 * We read the nested form first (that's what actually arrives today), then fall
 * back to the stock layouts so an SDK/gateway change doesn't silently zero the
 * numbers: v5 flat (inputTokens: number, cachedInputTokens), v6/v7
 * (inputTokenDetails.cacheReadTokens, …), and v4 (promptTokens).
 *
 * `providerMetadata` is an optional last-resort source: the gateway mirrors the
 * same counters under providerMetadata.anthropic.usage.
 */
export function extractUsage(u, providerMetadata) {
  const empty = { prompt: 0, completion: 0, total: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  if (!u) return empty;

  // `inputTokens`/`outputTokens` are objects on the gateway, numbers on stock SDKs.
  const inObj = typeof u.inputTokens === "object" && u.inputTokens ? u.inputTokens : {};
  const outObj = typeof u.outputTokens === "object" && u.outputTokens ? u.outputTokens : {};
  const inDet = u.inputTokenDetails || {};   // v6/v7
  const outDet = u.outputTokenDetails || {}; // v6/v7
  // Raw provider mirror: top-level on the gateway, else under providerMetadata.
  const raw = u.raw || providerMetadata?.anthropic?.usage || {};
  const am = providerMetadata?.anthropic || {};

  const prompt =
    num(inObj.total) || num(u.inputTokens) || num(u.promptTokens) || num(raw.input_tokens);
  const completion =
    num(outObj.total) || num(u.outputTokens) || num(u.completionTokens) || num(raw.output_tokens);
  // The gateway omits totalTokens (the SDK can't aggregate its shape), so sum.
  const total = num(u.totalTokens) || prompt + completion;

  const cacheRead =
    num(inObj.cacheRead) ||
    num(inDet.cacheReadTokens) ||
    num(u.cachedInputTokens) ||
    num(raw.cache_read_input_tokens);

  const cacheWrite =
    num(inObj.cacheWrite) ||
    num(inDet.cacheWriteTokens) ||
    num(raw.cache_creation_input_tokens) ||
    num(am.cacheCreationInputTokens);

  // Per-TTL cache-creation split (Anthropic native). Only the raw mirror
  // carries it; clients use it to break "缓存创建" into 5m vs 1h.
  const cc = raw.cache_creation || am.cacheCreation || {};
  const cacheWrite5m = num(cc.ephemeral_5m_input_tokens) || num(cc.ephemeral5mInputTokens);
  const cacheWrite1h = num(cc.ephemeral_1h_input_tokens) || num(cc.ephemeral1hInputTokens);

  return {
    prompt,
    completion,
    total,
    reasoning: num(outObj.reasoning) || num(outDet.reasoningTokens) || num(u.reasoningTokens),
    cacheRead,
    cacheWrite: cacheWrite || cacheWrite5m + cacheWrite1h,
    cacheWrite5m,
    cacheWrite1h,
  };
}

// Build Anthropic's native cache_creation breakdown object for the response
// usage. Only emit it when the upstream actually reported a per-TTL split, so
// clients that key off its presence don't see a phantom all-zero object on
// non-cached turns. Returns null when there's nothing to report.
export function cacheCreationBlock(u) {
  if (!u.cacheWrite5m && !u.cacheWrite1h) return null;
  return {
    ephemeral_5m_input_tokens: u.cacheWrite5m || 0,
    ephemeral_1h_input_tokens: u.cacheWrite1h || 0,
  };
}

export function mapFinishReason(r) {
  if (!r) return "stop";
  if (typeof r === "string") return r;
  const unified = r.unified || r;
  const map = {
    stop: "stop", length: "length", "content-filter": "content_filter",
    "tool-calls": "tool_calls", error: "error",
  };
  return map[unified] || unified;
}

export function mapAnthropicStopReason(finishReason, hasToolCalls) {
  if (hasToolCalls) return "tool_use";
  if (!finishReason || finishReason === "stop") return "end_turn";
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "content-filter" || finishReason === "content_filter") return "refusal";
  return "end_turn";
}

// Anthropic reports input_tokens as the NON-cached portion only; cache_read and
// cache_creation are separate and sum to the full context. The gateway's prompt
// count is the full total, so subtract the cached parts. Guard so we never go
// negative or double-subtract an upstream that already reports uncached-only.
export function anthropicInputTokens(u) {
  const cached = (u.cacheRead || 0) + (u.cacheWrite || 0);
  return u.prompt > cached ? u.prompt - cached : u.prompt;
}

// warnHighContext logs once per request when the full input context crosses the
// warn threshold — a heads-up that the model is entering the unreliable zone
// (hallucination / fake-user-turn continuation) and the session should compact.
export function warnHighContext(promptTokens, threshold, label) {
  if (threshold > 0 && promptTokens >= threshold) {
    console.warn(`[context] ⚠ ${label}: input=${promptTokens} tokens ≥ ${threshold} — 上下文过长,模型可能越界/幻觉,建议 /compact 或开新会话`);
  }
}

// ---------------------------------------------------------------------------
// Local token counting (for /v1/messages/count_tokens)
// ---------------------------------------------------------------------------
//
// Anthropic's exact tokenizer for the 4.x models is not public, and the Vercel
// AI Gateway / AI SDK channel exposes no native count_tokens endpoint. Rather
// than burn a real billed generateText call per estimate, we count locally with
// gpt-tokenizer (cl100k/o200k BPE) — not byte-identical to Claude, but far
// closer than chars/3.5 and good enough for context-watermark estimation. Free,
// instant, no upstream request. Falls back to chars/3.5 if the package is
// missing or fails to load (never crashes the endpoint).

let _encode = null;        // resolved encoder fn, or the chars-fallback
let _encodeReady = null;   // in-flight import promise (load once)

async function getEncoder() {
  if (_encode) return _encode;
  if (!_encodeReady) {
    _encodeReady = import("gpt-tokenizer")
      .then((mod) => {
        const enc = mod.encode || mod.default?.encode;
        if (typeof enc !== "function") throw new Error("no encode export");
        _encode = (text) => enc(text).length;
        return _encode;
      })
      .catch((e) => {
        console.warn(`[count_tokens] gpt-tokenizer unavailable, using char estimate: ${e.message}`);
        _encode = (text) => Math.ceil((text || "").length / 3.5);
        return _encode;
      });
  }
  return _encodeReady;
}

// Flatten an Anthropic system field (string | block[]) to countable text.
function systemText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n");
  }
  return "";
}

// Flatten one message's content (string | block[]) to countable text, including
// tool_use inputs and tool_result payloads — Claude Code sends these and they
// occupy real context.
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content || "");
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") { parts.push(String(block || "")); continue; }
    if (typeof block.text === "string") parts.push(block.text);
    if (block.type === "tool_use") parts.push(block.name || "", JSON.stringify(block.input || {}));
    if (block.type === "tool_result") {
      const c = block.content;
      parts.push(typeof c === "string" ? c : contentText(c));
    }
  }
  return parts.join("\n");
}

/**
 * Estimate input_tokens for an Anthropic count_tokens request locally.
 * Counts system + every message (content, tool calls, tool results) + tool
 * definitions, plus a small per-message framing overhead (role/structure
 * markers Claude adds). Async because the tokenizer is lazily imported.
 *
 * @returns {Promise<number>} estimated input token count (>= 0)
 */
export async function estimateInputTokens({ system, messages, tools }) {
  const encode = await getEncoder();
  let total = 0;

  const sys = systemText(system);
  if (sys) total += encode(sys);

  const msgs = Array.isArray(messages) ? messages : [];
  for (const msg of msgs) {
    total += encode(contentText(msg?.content));
    total += 4; // per-message framing (role + structural tokens), Anthropic-ish
  }

  if (Array.isArray(tools)) {
    for (const t of tools) {
      total += encode(`${t?.name || ""}\n${t?.description || ""}\n${JSON.stringify(t?.input_schema || t?.parameters || {})}`);
    }
  }

  return Math.max(0, total);
}

/**
 * Cheap synchronous input-size estimate (chars/4) for routing decisions —
 * drain-class detection and the proactive-rebind threshold only need the
 * order of magnitude, not tokenizer accuracy. Works on any request body
 * shape (Anthropic messages / OpenAI chat / Responses input / Gemini
 * contents) since it just measures the serialized payload.
 */
export function roughInputTokens(body) {
  try {
    const { system, messages, input, contents, instructions, tools } = body || {};
    const s = JSON.stringify({ system, messages, input, contents, instructions, tools });
    return Math.ceil((s ? s.length : 0) / 4);
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Media parts — one conversion shared by all four protocols
//
// AI SDK v7 DEPRECATED the `{ type:"image", image }` user-message content part.
// Per the official v7 migration guide:
//
//   "The { type: 'image', image, mediaType? } user-message content part is
//    deprecated. Use { type: 'file', data, mediaType } with an image mediaType
//    instead."
//   "Images are just files with an image media type, so the image-* aliases
//    collapse into the same shape — pass mediaType: 'image' (or a more specific
//    image/* subtype) instead"
//   — https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0
//
// The SDK still accepts the legacy form, but normalizes it and logs a
// deprecation warning per request. Emitting `file` directly produces the exact
// same wire bytes (verified for data URLs, bare base64 and remote URLs), so
// this is a pure conformance change, not a behavioural one.
//
// Two SDK behaviours worth knowing before touching this (both verified against
// the SDK, not assumed):
//
//   1. `mediaType` is REQUIRED on a file part — the reference lists it as
//      `mediaType: string` for FilePart versus `mediaType?: string` on the
//      deprecated ImagePart. Omitting it fails prompt validation outright:
//        "Invalid prompt: The messages do not match the ModelMessage[] schema".
//      Callers with no declared type must therefore supply a default, hence
//      `fallbackMediaType` below rather than an optional argument.
//
//   2. For INLINE data the SDK sniffs the leading bytes and OVERRIDES whatever
//      mediaType we declare (a JPEG labelled image/png goes out as image/jpeg).
//      Our value is really a fallback for unsniffable content. For URLs there
//      are no bytes to sniff, so the declared value is passed through verbatim
//      — which is exactly why omitting it there is unrecoverable.
// ---------------------------------------------------------------------------

/**
 * Build an AI SDK v7 file part.
 *
 * @param {string|URL} data - data URL, bare base64, or a remote URL.
 * @param {string} [mediaType] - IANA media type; falls back when absent/blank.
 * @param {string} [fallbackMediaType="application/octet-stream"] - used when
 *   the caller has no declared type. Never omitted: see note 1 above.
 * @param {string} [filename] - optional, forwarded when the protocol supplies it.
 */
export function filePart(data, mediaType, fallbackMediaType = "application/octet-stream", filename) {
  return {
    type: "file",
    data,
    mediaType: mediaType || fallbackMediaType,
    ...(filename && { filename }),
  };
}

/**
 * Build a file part for an image whose media type may be unknown.
 *
 * Prefers, in order: an explicitly declared type, the type embedded in a data
 * URL prefix, then the bare top-level `"image"`. That last fallback is the
 * idiom the migration guide prescribes for "an image, subtype undetermined",
 * and it is byte-for-byte what the SDK itself produced when normalizing the
 * deprecated image part — so remote-URL images keep their exact prior wire
 * form. Guessing a concrete subtype (image/png for a .webp URL) would instead
 * assert something we never verified.
 */
export function imageFilePart(source, mediaType) {
  const fromDataUrl =
    typeof source === "string" && source.startsWith("data:")
      ? source.slice(5, source.indexOf(";")) || null
      : null;
  return filePart(source, mediaType || fromDataUrl, "image");
}

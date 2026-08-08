/**
 * Relay request logging.
 *
 * The relay used to print request lines with bare `console.log` and ad-hoc
 * `key=value` strings. Under real traffic that produced a wall of text: two
 * lines per request, the model id repeated twice per line, and — worst — the AI
 * SDK's default `onError` dumping the entire error object (~40 lines of nested
 * provider metadata) for a single 402.
 *
 * This module gives every protocol one aligned line per completed request, so
 * the eye can scan a column instead of parsing prose. It sits on top of
 * core/logger.mjs (levels, JSON mode, colour detection) rather than beside it.
 *
 * Design notes:
 *   · Columns are padded to fixed widths so model/tokens/duration line up. When
 *     a value overflows its column the line just gets longer — never truncated,
 *     because a clipped model id is worse than a ragged line.
 *   · Duration is colour-graded (>10s amber, >30s red). Latency is the number
 *     an operator actually scans for, and a raw string hides outliers.
 *   · Provider prefixes are dropped from model ids ("anthropic/claude-opus-5"
 *     → "claude-opus-5"): the prefix is identical on nearly every line, so it
 *     costs 10 columns and carries almost no information. The full gateway id
 *     is still logged at debug level.
 */
import { createLogger } from "./logger.mjs";

const log = createLogger("relay");

const useColor = process.stdout.isTTY && (process.env.LOG_FORMAT || "").toLowerCase() !== "json" && process.env.NO_COLOR === undefined;
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = (s) => c("90", s);
const bold = (s) => c("1", s);

/** Column widths — tuned so the common case (claude-*, 4-6 digit tokens) aligns. */
const W_PROTO = 4;
const W_MODEL = 17;
const W_TOKENS = 8;
const W_ELAPSED = 7;
const W_COST = 11;   // fits "~$0.000029" and "    $12.50"
const W_CACHE = 13;  // fits "↓375.8k ↑375.8k"

/** Status column. Success prints a blank so the model column stays aligned with
 * ✗ / ⚠ lines — a ragged first column defeats the point of the table. */
const MARK_OK = " ";

/** 375797 → "375.8k". Keeps the token column narrow without losing magnitude. */
function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1000000) return (v / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return (v / 1000000).toFixed(2).replace(/\.00$/, "") + "M";
}

/** Colour-grade the duration: slow requests should be visible without reading. */
function fmtElapsed(ms) {
  const s = (ms / 1000).toFixed(2) + "s";
  const padded = s.padStart(W_ELAPSED);
  if (!useColor) return padded;
  if (ms > 30000) return c("31", padded); // red
  if (ms > 10000) return c("33", padded); // amber
  return c("32", padded); // green
}

/**
 * Per-request cost in USD.
 *
 * The value is the gateway's own authoritative figure
 * (`providerMetadata.gateway.cost`) — verified present on this upstream for
 * both Anthropic and Google models, reported as a USD string like "0.000029".
 * The relay only falls back to a local price-table estimate when the field is
 * missing, and marks that case with a leading "~".
 *
 * Significant digits scale with magnitude rather than the unit, because real
 * requests span four orders: a 13-token haiku call costs $0.000029 while a
 * 375k-token opus call costs dollars. A fixed `toFixed(2)` would print the
 * cheap one as `$0.00` — losing exactly the signal that shows caching working.
 */
function fmtCost(usd) {
  if (!(usd > 0)) return "";
  if (usd < 0.01) return `$${usd.toFixed(6)}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * Prompt-cache activity: `↓` tokens read from cache, `↑` tokens written to it.
 *
 * Both are colour-coded because they mean opposite things for the bill: a read
 * costs 0.1x base input (green — the cache is paying off), a write costs
 * 1.25-2x (amber — you paid a premium that only earns back on a later read).
 * Seeing a long run of `↑` with no `↓` is the signature of a cache that keeps
 * getting invalidated, which is otherwise invisible until the bill arrives.
 *
 * Prints nothing when neither happened, so non-cacheable traffic stays clean.
 */
function fmtCache(read, write) {
  const r = Number(read) || 0;
  const w = Number(write) || 0;
  if (!r && !w) return "";
  const parts = [];
  if (r) parts.push(c("32", `↓${fmtTokens(r)}`));
  if (w) parts.push(c("33", `↑${fmtTokens(w)}`));
  return parts.join(" ");
}

/** Visible width of a string, ignoring ANSI colour escapes — padStart/padEnd
 * count those bytes, which would silently break column alignment. */
function padVisible(s, width) {
  const visible = s.replace(/\x1b\[[0-9;]*m/g, "").length;
  return visible >= width ? s : " ".repeat(width - visible) + s;
}

/** "anthropic/claude-opus-5" → "claude-opus-5" (see design note above). */
function shortModel(id) {
  const s = String(id || "?");
  const slash = s.indexOf("/");
  return slash === -1 ? s : s.slice(slash + 1);
}

/**
 * One line for a completed request.
 *
 * @param {object} o
 * @param {string} o.proto     short protocol tag: "msg" | "chat" | "resp" | "gem" | "img"
 * @param {string} o.model     gateway model id
 * @param {number} o.tokens    total tokens
 * @param {number} o.ms        wall-clock duration
 * @param {string} [o.keyLabel] stable key identity (see gateway.mjs#keyLabel);
 *        preferred over keyIndex, which is only an array position
 * @param {string} [o.stop]    finish reason
 * @param {number} [o.tools]   tool-call count, omitted when zero
 * @param {boolean} [o.stream]
 * @param {number} [o.usd]     request cost; omitted when unknown
 * @param {boolean} [o.estimated] true when usd came from the local price table
 *                                rather than the gateway's reported figure
 * @param {number} [o.cacheRead]  prompt tokens served from cache
 * @param {number} [o.cacheWrite] prompt tokens written to cache
 */
export function logRequest({ proto, model, tokens, ms, keyLabel, stop, tools, stream, usd, estimated, cacheRead, cacheWrite }) {
  const cost = fmtCost(usd);
  const parts = [
    MARK_OK,
    c("36", String(proto).padEnd(W_PROTO)),
    bold(shortModel(model).padEnd(W_MODEL)),
    dim("→"),
    String(fmtTokens(tokens)).padStart(W_TOKENS),
    dim("tok"),
    fmtElapsed(ms),
    // "~" marks a locally estimated cost so it is never mistaken for the
    // gateway's authoritative figure.
    c("35", `${estimated && cost ? "~" : " "}${cost}`.padStart(W_COST)),
    padVisible(fmtCache(cacheRead, cacheWrite), W_CACHE),
    dim(
      [
        keyLabel ? `key ${keyLabel}` : null,
        stop || null,
        tools ? `⚒${tools}` : null,
        stream ? null : "sync",
      ]
        .filter(Boolean)
        .join(" "),
    ),
  ];
  log.compact.info(parts.join(" "));
}

/**
 * One line for a failed request. Replaces the SDK's raw error dump: the status
 * and code are what an operator acts on, and the full object is available at
 * debug level via logUpstreamErrorDetail.
 */
export function logRequestError({ proto, status, code, message, keyLabel, action }) {
  const head = `${c("31", "✗")} ${c("36", String(proto).padEnd(W_PROTO))}`;
  const what = c("31", `${status || "?"}${code ? ` ${code}` : ""}`);
  const tail = [keyLabel ? `key ${keyLabel}` : null, action || null]
    .filter(Boolean)
    .join(" → ");
  log.compact.error(`${head} ${what}${message ? ` ${dim(truncate(message, 90))}` : ""}${tail ? ` ${dim(tail)}` : ""}`);
}

/** Full error object, debug only — this is the ~40-line dump we removed. */
export function logUpstreamErrorDetail(scope, err) {
  log.debug(`${scope} upstream error detail`, { err });
}

/**
 * Per-request diagnostics that used to print unconditionally: first-byte
 * latency, context-management passthrough, salvaged tool calls, client
 * disconnects. Each is useful when investigating one request and pure noise
 * across thousands, so they live at debug (`LOG_LEVEL=debug`).
 */
export function debugLog(msg, fields) {
  log.debug(msg, fields);
}

/** A noteworthy-but-not-fatal condition, in the same compact style. */
export function logThinkingWarn(msg) {
  log.compact.warn(`${c("33", "⚠")} ${c("36", "think".padEnd(W_PROTO))} ${dim(msg)}`);
}

/**
 * Non-request lifecycle events (key cooldown, pool sync, model catalog) in the
 * same aligned style, so they interleave cleanly with request lines instead of
 * each subsystem inventing its own `[prefix]` format.
 */
const EVENT_MARK = { info: ["36", " "], warn: ["33", "⚠"], error: ["31", "✗"] };

export function logEvent(level, scope, msg) {
  const [colour, mark] = EVENT_MARK[level] || EVENT_MARK.info;
  const prefix = mark === " " ? " " : c(colour, mark);
  const line = `${prefix} ${c("36", String(scope).padEnd(W_PROTO))} ${dim(msg)}`;
  (log.compact[level] || log.compact.info)(line);
}

function truncate(s, n) {
  const str = String(s);
  return str.length <= n ? str : str.slice(0, n - 1) + "…";
}

/** Shared `onError` for streamText/generateText — suppresses the SDK's own
 * console.error(error) dump. The relay's own handlers report the failure with
 * context; the raw object only helps when debugging, so it goes to debug. */
export function silenceSdkError(scope) {
  return ({ error }) => {
    log.debug(`${scope} sdk error`, { err: error instanceof Error ? error : new Error(String(error)) });
  };
}

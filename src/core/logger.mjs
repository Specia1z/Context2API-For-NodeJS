/**
 * Structured logging.
 *
 * One logger, one format, no dependency. Every subsystem gets a named child so
 * a line can always be traced back to its origin (`[pool.registrar]`) without
 * each module inventing its own console.log prefix — which is what the code
 * being replaced did, making log filtering impossible.
 *
 * JSON mode (`LOG_FORMAT=json`) exists because the pretty format is for humans
 * tailing a terminal, and anything shipping logs to a collector needs machine
 * -parseable output. Choosing at startup avoids per-call branching.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const COLORS = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const RESET = "\x1b[0m";

let minLevel = LEVELS[(process.env.LOG_LEVEL || "info").toLowerCase()] ?? LEVELS.info;
let asJson = (process.env.LOG_FORMAT || "").toLowerCase() === "json";
// Colour only when a human is actually watching.
let useColor = process.stdout.isTTY && !asJson && process.env.NO_COLOR === undefined;

export function configureLogging({ level, format } = {}) {
  if (level && level.toLowerCase() in LEVELS) minLevel = LEVELS[level.toLowerCase()];
  if (format) {
    asJson = format.toLowerCase() === "json";
    useColor = process.stdout.isTTY && !asJson && process.env.NO_COLOR === undefined;
  }
}

/**
 * Machine timestamp: full ISO-8601 in UTC.
 *
 * JSON output keeps UTC on purpose — a log collector aggregates across hosts
 * in different zones, and an unqualified local time cannot be ordered against
 * anything. The `Z` suffix makes the offset explicit.
 */
function ts() {
  return new Date().toISOString();
}

/**
 * Human timestamp: HH:MM:SS in the machine's LOCAL zone.
 *
 * Pretty output previously sliced `toISOString()`, which is UTC — so on a
 * GMT+8 host every line read 8 hours behind the wall clock. Nothing was
 * mismatched internally, but it made logs impossible to line up against
 * anything else the operator was looking at (a client-side error, a screenshot
 * timestamp, "what happened just now"). Terminal logs are read by a person
 * sitting in one timezone; that is the one place local time is the right call.
 */
function localTime(withMillis = false) {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const base = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return withMillis ? `${base}.${p(d.getMilliseconds(), 3)}` : base;
}

function emit(level, scope, msg, fields, compact) {
  if (LEVELS[level] < minLevel) return;
  const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;

  if (asJson) {
    // JSON output is unaffected by `compact` — a collector needs the level and
    // scope regardless of how the terminal renders it.
    stream.write(JSON.stringify({ ts: ts(), level, scope, msg, ...fields }) + "\n");
    return;
  }

  // Compact lines carry their own visual structure (see core/reqlog.mjs) and
  // are emitted once per request, so the `INFO [scope]` prefix would repeat
  // identically on every line — 14 columns of pure noise. Sub-second precision
  // goes too: request durations are logged explicitly in the line itself.
  let line;
  if (compact) {
    line = `${dimText(localTime())} ${msg}`;
  } else {
    line = `${localTime(true)} `;
    if (useColor) line += `${COLORS[level]}${level.toUpperCase().padEnd(5)}${RESET} `;
    else line += `${level.toUpperCase().padEnd(5)} `;
    line += `[${scope}] ${msg}`;
  }

  if (fields && Object.keys(fields).length) {
    const pairs = Object.entries(fields)
      .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
      .join(" ");
    line += ` ${useColor ? "\x1b[90m" : ""}${pairs}${useColor ? RESET : ""}`;
  }
  stream.write(line + "\n");
}

function dimText(s) {
  return useColor ? `\x1b[90m${s}${RESET}` : s;
}

/**
 * Create a scoped logger.
 *
 * Errors are unwrapped rather than stringified: `new Error()` serialises to
 * `{}` in JSON mode, so an error field would silently lose everything that
 * matters at exactly the moment it matters most.
 */
export function createLogger(scope) {
  const wrap = (level, compact) => (msg, fields) => {
    if (fields instanceof Error) fields = { err: fields.message, stack: fields.stack };
    else if (fields?.err instanceof Error) {
      fields = { ...fields, err: fields.err.message, stack: fields.err.stack };
    }
    emit(level, scope, msg, fields, compact);
  };
  return {
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    error: wrap("error"),
    /** Pre-formatted one-liners that supply their own structure — skips the
     * `LEVEL [scope]` prefix. Used by core/reqlog.mjs for per-request lines. */
    compact: {
      info: wrap("info", true),
      warn: wrap("warn", true),
      error: wrap("error", true),
    },
    /** Derive a sub-scope, e.g. log.child("registrar") → "pool.registrar". */
    child: (sub) => createLogger(`${scope}.${sub}`),
  };
}

export const log = createLogger("app");

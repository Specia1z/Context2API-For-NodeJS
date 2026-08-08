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

function ts() {
  return new Date().toISOString();
}

function emit(level, scope, msg, fields) {
  if (LEVELS[level] < minLevel) return;
  const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;

  if (asJson) {
    stream.write(JSON.stringify({ ts: ts(), level, scope, msg, ...fields }) + "\n");
    return;
  }

  let line = `${ts().slice(11, 23)} `;
  if (useColor) line += `${COLORS[level]}${level.toUpperCase().padEnd(5)}${RESET} `;
  else line += `${level.toUpperCase().padEnd(5)} `;
  line += `[${scope}] ${msg}`;

  if (fields && Object.keys(fields).length) {
    const pairs = Object.entries(fields)
      .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
      .join(" ");
    line += ` ${useColor ? "\x1b[90m" : ""}${pairs}${useColor ? RESET : ""}`;
  }
  stream.write(line + "\n");
}

/**
 * Create a scoped logger.
 *
 * Errors are unwrapped rather than stringified: `new Error()` serialises to
 * `{}` in JSON mode, so an error field would silently lose everything that
 * matters at exactly the moment it matters most.
 */
export function createLogger(scope) {
  const wrap = (level) => (msg, fields) => {
    if (fields instanceof Error) fields = { err: fields.message, stack: fields.stack };
    else if (fields?.err instanceof Error) {
      fields = { ...fields, err: fields.err.message, stack: fields.err.stack };
    }
    emit(level, scope, msg, fields);
  };
  return {
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    error: wrap("error"),
    /** Derive a sub-scope, e.g. log.child("registrar") → "pool.registrar". */
    child: (sub) => createLogger(`${scope}.${sub}`),
  };
}

export const log = createLogger("app");

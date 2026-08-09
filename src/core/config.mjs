/**
 * Centralised, validated configuration.
 *
 * Every environment variable is declared here once, with its type, default and
 * constraints. The code being replaced read `process.env` from a dozen modules,
 * which meant:
 *   - no single place to see what is configurable,
 *   - typos failing silently (a misspelled var just used the default forever),
 *   - invalid values (`PORT=abc`, `AUTOFILL_TARGET < AUTOFILL_MIN`) surfacing as
 *     confusing runtime behaviour instead of a startup error.
 *
 * Validation runs ONCE at boot and fails loudly. A service that refuses to start
 * on bad config is far cheaper to debug than one that starts and misbehaves.
 */
import { createLogger } from "./logger.mjs";

const log = createLogger("config");

// ---------- coercion helpers ----------

const errors = [];
const warnings = [];

function raw(key, aliases = []) {
  for (const k of [key, ...aliases]) {
    const v = process.env[k];
    if (v !== undefined && v !== "") {
      if (k !== key) warnings.push(`${k} 已弃用，请改用 ${key}`);
      return v;
    }
  }
  return undefined;
}

function str(key, def = "", { aliases = [], choices } = {}) {
  const v = raw(key, aliases) ?? def;
  if (choices && v && !choices.includes(v)) {
    errors.push(`${key}="${v}" 无效，可选值: ${choices.join(" | ")}`);
  }
  return v;
}

function int(key, def, { min, max, aliases = [] } = {}) {
  const v = raw(key, aliases);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    errors.push(`${key}="${v}" 必须是整数`);
    return def;
  }
  if (min !== undefined && n < min) {
    errors.push(`${key}=${n} 小于最小值 ${min}`);
    return def;
  }
  if (max !== undefined && n > max) {
    errors.push(`${key}=${n} 大于最大值 ${max}`);
    return def;
  }
  return n;
}

function num(key, def, { min, max } = {}) {
  const v = raw(key);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    errors.push(`${key}="${v}" 必须是数字`);
    return def;
  }
  if (min !== undefined && n < min) { errors.push(`${key}=${n} 小于 ${min}`); return def; }
  if (max !== undefined && n > max) { errors.push(`${key}=${n} 大于 ${max}`); return def; }
  return n;
}

function bool(key, def, { aliases = [] } = {}) {
  const v = raw(key, aliases);
  if (v === undefined) return def;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  errors.push(`${key}="${v}" 不是布尔值 (可用 true/false/1/0/yes/no/on/off)`);
  return def;
}

function list(key, def = []) {
  const v = raw(key);
  if (v === undefined) return def;
  return v.split(/[,\n\r]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Parse an "HH:MM-HH:MM" off-peak window. Empty = always allowed.
 * Ranges may wrap midnight ("23:00-06:00").
 */
const EMPTY_WINDOW = { ok: false, start: 0, end: 0, raw: "" };

/**
 * Parse an "HH:MM-HH:MM" string into the window shape `inWindow` expects.
 *
 * Exported because the value can arrive at runtime as well as from .env: the
 * WebUI posts a plain string to PUT /api/autofill. Assigning that string
 * straight onto the config produced an object-shaped field holding a string,
 * and since `inWindow` tests `w?.ok`, an undefined `ok` reads as "no window"
 * — the time restriction silently stopped applying while the UI still showed
 * it as set. Returns `{ ok:false }` for anything unparseable, which means
 * "always allowed" rather than "never".
 */
export function parseTimeWindow(value) {
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) return { ...EMPTY_WINDOW };
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(v);
  if (!m) return { ...EMPTY_WINDOW };
  const [sh, sm, eh, em] = m.slice(1).map(Number);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return { ...EMPTY_WINDOW };
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  if (start === end) return { ...EMPTY_WINDOW };
  return { ok: true, start, end, raw: v };
}

function timeWindow(key) {
  const v = raw(key);
  if (!v) return { ...EMPTY_WINDOW };
  const parsed = parseTimeWindow(v);
  if (!parsed.ok) errors.push(`${key}="${v}" 格式应为 HH:MM-HH:MM（且起止不同、时间合法）`);
  return parsed;
}

/** Is `date` inside the window? Handles ranges that wrap midnight. */
export function inWindow(w, date = new Date()) {
  if (!w?.ok) return true;
  const m = date.getHours() * 60 + date.getMinutes();
  return w.start < w.end ? m >= w.start && m < w.end : m >= w.start || m < w.end;
}

// ---------- the config ----------

function build() {
  const cfg = {
    server: {
      host: str("HOST", "0.0.0.0"),
      port: int("PORT", 8000, { min: 1, max: 65535 }),
      relayApiKey: str("RELAY_API_KEY"),
      bodyLimit: str("BODY_LIMIT", "10mb"),
    },

    log: {
      level: str("LOG_LEVEL", "info", { choices: ["debug", "info", "warn", "error", "silent"] }),
      format: str("LOG_FORMAT", "pretty", { choices: ["pretty", "json"] }),
    },

    upstream: {
      gatewayUrl: str("CONTEXT_GATEWAY_URL", "https://workspace.context.ai/api/inference/vercel/v1/ai"),
      timeoutMs: int("UPSTREAM_TIMEOUT_MS", 300_000, { min: 0 }),
      maxConnections: int("UPSTREAM_MAX_CONNECTIONS", 64, { min: 1, max: 1024 }),
      keepAliveMs: int("UPSTREAM_KEEPALIVE_MS", 30_000, { min: 1000 }),
    },

    keys: {
      static: list("CONTEXT_API_KEY"),
      cooldownSec: int("KEY_COOLDOWN_SEC", 300, { min: 1 }),
      maxFailoverAttempts: int("MAX_FAILOVER_ATTEMPTS", 8, { min: 1, max: 100 }),
      lowCreditsDrain: int("LOW_CREDITS_DRAIN", 150, { min: 0 }),
      rebindMaxTokens: int("REBIND_MAX_TOKENS", 30_000, { min: 0 }),
      creditsPerDollar: num("CREDITS_PER_DOLLAR", 200, { min: 1 }),
      minUsableCredits: int("MIN_USABLE_CREDITS", 5, { min: 0 }),
    },

    cache: {
      enabled: bool("ENABLE_PROMPT_CACHE", true),
      ttlStable: int("CACHE_TTL_STABLE", 300, { min: 0 }),
      ttlTail: int("CACHE_TTL_TAIL", 300, { min: 0 }),
      // How long snapshot views may serve without reloading. Bounds staleness
      // of the key list; reads never touch SQLite inside this window.
      snapshotTtlMs: int("SNAPSHOT_TTL_MS", 5000, { min: 100 }),
    },

    affinity: {
      enabled: bool("ENABLE_SESSION_AFFINITY", true),
      ttlMs: int("AFFINITY_TTL_MS", 3_600_000, { min: 1000 }),
      maxEntries: int("AFFINITY_MAX_ENTRIES", 10_000, { min: 100 }),
    },

    pool: {
      // "embedded" runs the account pool inside this process (no HTTP polling,
      // no masked-key round trip); "remote" talks to a standalone pool service;
      // "off" leaves the relay on static CONTEXT_API_KEY only.
      mode: str("POOL_MODE", "off", { choices: ["off", "embedded", "remote"] }),
      dbPath: str("DB_PATH", "data/pool.db"),
      // Remote-pool mode: only used when the pool runs as a separate service.
      url: str("ACCOUNT_POOL_URL").replace(/\/+$/, ""),
      token: str("ACCOUNT_POOL_TOKEN"),
      refreshSec: int("ACCOUNT_POOL_REFRESH_SEC", 60, { min: 5 }),
      usagePushSec: int("USAGE_PUSH_SEC", 60, { min: 0 }),
      creditRefreshMin: int("REFRESH_INTERVAL_MIN", 30, { min: 0 }),
      reviveMin: int("REVIVE_INTERVAL_MIN", 360, { min: 0 }),
      // Purge of failed/pending rows. 0 disables it.
      cleanupMin: int("CLEANUP_INTERVAL_MIN", 60, { min: 0 }),
    },

    registrar: {
      concurrency: int("CONCURRENCY", 3, { min: 1, max: 50 }),
      accountPassword: str("ACCOUNT_PASSWORD"),
      keyName: str("KEY_NAME", "context2api"),
      otpTimeoutSec: int("OTP_TIMEOUT_SEC", 120, { min: 10, max: 600 }),
      skipOtp: bool("SKIP_OTP", true),
      maxRetries: int("MAX_RETRIES", 2, { min: 0, max: 10 }),
      mail: {
        provider: str("MAIL_PROVIDER", "cfmail", { choices: ["cfmail", "vmail", "temporam"] }),
        baseUrl: str("MAIL_BASE_URL").replace(/\/+$/, ""),
        adminAuth: str("MAIL_ADMIN_AUTH"),
        apiKey: str("MAIL_API_KEY"),
        domain: str("MAIL_DOMAIN"),
        expiresIn: int("MAIL_EXPIRES_IN", 0, { min: 0 }),
        // cfmail only: request a random subdomain per mailbox
        // (name@<random>.<domain>). The API has no server-side "always
        // randomise" switch, so it must be sent explicitly. Set false for a
        // deployment that lacks the feature.
        randomSubdomain: bool("MAIL_RANDOM_SUBDOMAIN", true),
      },
      // Optional anti-bot fallback. Measured 2026-08: upstream never demands
      // it, so this stays off the happy path entirely.
      powEnabled: bool("POW_ENABLED", true),
      // Cloudflare Turnstile. Upstream started gating sign-up/sign-in with it
      // (2026-08); without a key those steps fail with a message saying so.
      captcha: {
        // capsolver = 打码服务；browser = 本机浏览器加载真实验证框；off = 不求解
        mode: str("CAPTCHA_MODE", "capsolver", { choices: ["capsolver", "browser", "off"] }),
        apiKey: str("CAPSOLVER_API_KEY"),
        // Fallback only — the live site key is read from the deployment's
        // runtime-config at solve time so an upstream rotation self-heals.
        siteKey: str("TURNSTILE_SITE_KEY", "0x4AAAAAAEK81_bky6MwoH4U"),
        timeoutMs: int("CAPSOLVER_TIMEOUT_MS", 120_000, { min: 10_000, max: 300_000 }),
        // Headless works once the UA is overridden (see captcha-browser.mjs):
        // measured 6/6 at ~8.2s vs headed 3/3 at ~11.5s. Default to headless so
        // a server with no display works out of the box.
        headless: bool("CAPTCHA_BROWSER_HEADLESS", true),
        browserPath: str("CAPTCHA_BROWSER_PATH"),
      },
    },

    proxy: {
      enabled: bool("PROXY_ENABLED", false),
      list: list("PROXY_POOL"),
      cooldownSec: int("PROXY_COOLDOWN_SEC", 120, { min: 0 }),
      // Ceiling for exponential backoff; beyond this the proxy is either fixed
      // or gone, and waiting longer only delays finding out which.
      maxCooldownSec: int("PROXY_MAX_COOLDOWN_SEC", 1800, { min: 0 }),
      // Consecutive failures before auto-disabling. 0 = never auto-disable.
      maxFailures: int("PROXY_MAX_FAILURES", 5, { min: 0 }),
      checkIntervalMin: int("PROXY_CHECK_INTERVAL_MIN", 30, { min: 0 }),
    },

    autofill: {
      enabled: bool("AUTOFILL_ENABLED", false),
      minCredits: int("AUTOFILL_MIN_CREDITS", 3000, { min: 1 }),
      targetCredits: int("AUTOFILL_TARGET_CREDITS", 12_000, { min: 1 }),
      dailyCap: int("AUTOFILL_DAILY_CAP", 50, { min: 0 }),
      maxPerRun: int("AUTOFILL_MAX_PER_RUN", 20, { min: 0 }),
      window: timeWindow("AUTOFILL_WINDOW"),
      backoffBaseMin: int("AUTOFILL_BACKOFF_BASE_MIN", 30, { min: 1 }),
      backoffMaxMin: int("AUTOFILL_BACKOFF_MAX_MIN", 480, { min: 1 }),
    },

    admin: {
      apiToken: str("API_TOKEN"),
      password: str("ADMIN_PASSWORD"),
      passwordHash: str("ADMIN_PASSWORD_HASH"),
      jwtSecret: str("JWT_SECRET"),
      sessionTtlHours: int("SESSION_TTL_HOURS", 24, { min: 1 }),
    },

    sentinel: {
      enabled: bool("ENABLE_UPSTREAM_SENTINEL", true, { aliases: ["ENABLE_UPSTREAM_SENTIN"] }),
      startupCheck: bool("ENABLE_UPSTREAM_SENTINEL_STARTUP_CHECK", false, {
        aliases: ["UPSTREAM_SENTINEL_STARTUP_CHECK"],
      }),
      probeIntervalSec: int("PROBE_INTERVAL_SEC", 60, { min: 5 }),
      probeModel: str("PROBE_MODEL", "anthropic/claude-haiku-4.5"),
    },

    alert: {
      smtpHost: str("SMTP_HOST"),
      smtpPort: int("SMTP_PORT", 587, { min: 1, max: 65535 }),
      smtpUser: str("SMTP_USER"),
      smtpPass: str("SMTP_PASS"),
      smtpFrom: str("SMTP_FROM"),
      to: list("ALERT_TO"),
      webhookType: str("ALERT_WEBHOOK_TYPE", "", { choices: ["", "message_pusher", "serverchan"] }),
      webhookUrl: str("ALERT_WEBHOOK_URL", "", { aliases: ["MESSAGE_PUSHER_WEBHOOK_URL"] }),
      serverchanKey: str("SERVERCHAN_SENDKEY", "", { aliases: ["SERVER_CHAN_SENDKEY"] }),
    },

    misc: {
      turnGuard: bool("ENABLE_TURN_GUARD", true),
    },
  };

  cfg.server.smtpSecure = bool("SMTP_SECURE", cfg.alert.smtpPort === 465);
  cfg.alert.smtpFrom ||= cfg.alert.smtpUser;

  // ----- cross-field checks (a value can be individually valid but jointly wrong) -----

  if (cfg.autofill.enabled && cfg.autofill.targetCredits <= cfg.autofill.minCredits) {
    errors.push(
      `AUTOFILL_TARGET_CREDITS (${cfg.autofill.targetCredits}) 必须大于 ` +
      `AUTOFILL_MIN_CREDITS (${cfg.autofill.minCredits})，否则补到目标后立刻再次触发，反复抖动`,
    );
  }
  if (cfg.autofill.enabled && cfg.pool.creditRefreshMin === 0) {
    warnings.push("自动补号依赖积分刷新周期触发，但 REFRESH_INTERVAL_MIN=0（已禁用刷新）");
  }
  if (cfg.autofill.backoffMaxMin < cfg.autofill.backoffBaseMin) {
    errors.push("AUTOFILL_BACKOFF_MAX_MIN 不能小于 AUTOFILL_BACKOFF_BASE_MIN");
  }
  if (cfg.proxy.enabled && cfg.proxy.list.length === 0) {
    warnings.push("PROXY_ENABLED=true 但 PROXY_POOL 为空，将退回直连");
  }
  if (cfg.keys.static.length === 0 && !cfg.pool.url && !cfg.pool.dbPath) {
    errors.push("必须配置 CONTEXT_API_KEY、ACCOUNT_POOL_URL 或 DB_PATH 之一");
  }
  if (cfg.keys.rebindMaxTokens > 0 && cfg.keys.lowCreditsDrain === 0) {
    warnings.push("LOW_CREDITS_DRAIN=0 会禁用积分感知路由的低余额改绑");
  }

  return cfg;
}

export const config = build();

/**
 * Report problems and abort on hard errors.
 *
 * Called explicitly from the entrypoint (not at import time) so tests can
 * import the config module without a bad env killing the process.
 */
export function validateConfig({ exitOnError = true } = {}) {
  for (const w of warnings) log.warn(w);
  if (errors.length) {
    for (const e of errors) log.error(e);
    if (exitOnError) {
      log.error(`配置校验失败：${errors.length} 个错误，已停止启动`);
      process.exit(1);
    }
  }
  return { errors: [...errors], warnings: [...warnings] };
}

/** Config with secrets masked — safe for logs and the admin API. */
export function redactedConfig() {
  const clone = structuredClone(config);
  const mask = (v) => (v ? "***" : "");
  clone.server.relayApiKey = mask(clone.server.relayApiKey);
  clone.keys.static = clone.keys.static.map(() => "***");
  clone.pool.token = mask(clone.pool.token);
  clone.admin = {
    ...clone.admin,
    apiToken: mask(clone.admin.apiToken),
    password: mask(clone.admin.password),
    passwordHash: mask(clone.admin.passwordHash),
    jwtSecret: mask(clone.admin.jwtSecret),
  };
  clone.alert.smtpPass = mask(clone.alert.smtpPass);
  clone.alert.serverchanKey = mask(clone.alert.serverchanKey);
  clone.registrar.accountPassword = mask(clone.registrar.accountPassword);
  clone.registrar.mail.adminAuth = mask(clone.registrar.mail.adminAuth);
  clone.registrar.mail.apiKey = mask(clone.registrar.mail.apiKey);
  clone.proxy.list = clone.proxy.list.map((u) => u.replace(/\/\/[^@]+@/, "//***@"));
  return clone;
}

/**
 * CapSolver client for Cloudflare Turnstile.
 *
 * The upstream added Turnstile to its auth endpoints (measured 2026-08-09):
 *   POST /api/auth/sign-up/email  → 400 {"code":"MISSING_RESPONSE"}
 *   POST /api/auth/sign-in/email  → 400 {"code":"MISSING_RESPONSE"}
 * `verify-email` is NOT gated — it validates the OTP directly.
 *
 * The token travels as the `x-captcha-response` HEADER, not a body field. That
 * is stated in the upstream's own bundle:
 *   "the auth pages render the Turnstile widget and send its token as the
 *    x-captcha-response header"
 *
 * Site key comes from the deployment's runtime config
 * (VITE_TURNSTILE_SITE_KEY) rather than being hardcoded, so a key rotation
 * upstream does not silently break every registration — see fetchSiteKey.
 *
 * Solving is opt-in: without CAPSOLVER_API_KEY the registrar behaves exactly as
 * before and fails at sign-up with a message naming the missing setting, which
 * is more useful than a bare 400.
 */
import { fetch as undiciFetch } from "undici";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.captcha");

/**
 * Solving service endpoint.
 *
 * Overridable so a self-hosted solver can be used instead of CapSolver's
 * hosted API. python/solver_service.py implements the same three endpoints, so
 * pointing this at it needs no other change.
 */
const API_BASE = (process.env.CAPSOLVER_BASE || "https://api.capsolver.com")
  .replace(/\/+$/, "");

/** CapSolver quotes 1-20s; past that the task is almost certainly stuck. */
const DEFAULT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 2_000;
/** CapSolver rejects polling faster than ~1s and the first result is never instant. */
const FIRST_POLL_DELAY_MS = 3_000;

export class CaptchaError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = "CaptchaError";
    this.code = code;
  }
}

/**
 * Read the Turnstile site key from the deployment's runtime config.
 *
 * Cached per base URL: it is a build-time constant upstream, but re-reading it
 * on every registration would add a request to a flow that is already
 * rate-limit sensitive.
 */
const siteKeyCache = new Map();

export async function fetchSiteKey(base, { dispatcher, signal } = {}) {
  if (siteKeyCache.has(base)) return siteKeyCache.get(base);
  try {
    const res = await undiciFetch(`${base}/runtime-config.js`, {
      dispatcher,
      signal: signal ?? AbortSignal.timeout(20_000),
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!res.ok) return null;
    const text = await res.text();
    // The file is `window.__X__ = {...}` — pull the JSON object out rather than
    // eval'ing remote script.
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    const cfg = JSON.parse(text.slice(start, end + 1));
    const key = cfg.VITE_TURNSTILE_SITE_KEY || null;
    if (key) {
      siteKeyCache.set(base, key);
      log.debug("已获取 Turnstile site key", { key });
    }
    return key;
  } catch (e) {
    log.warn("读取 Turnstile site key 失败，将使用配置值", { err: e.message });
    return null;
  }
}

/** Forget cached site keys. Used by tests and after a rotation is suspected. */
export function clearSiteKeyCache() {
  siteKeyCache.clear();
}

async function callApi(apiBase, path, body, { signal } = {}) {
  const res = await undiciFetch(apiBase + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    // Deliberately NOT routed through the registration proxy: CapSolver is a
    // third-party service, not the target site, and sending it through a
    // rotating residential proxy only adds failure modes.
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new CaptchaError(`CapSolver 响应不是合法 JSON: ${text.slice(0, 120)}`);
  }
  if (json.errorId) {
    throw new CaptchaError(
      `CapSolver ${path}: ${json.errorCode ?? "未知错误"} — ${json.errorDescription ?? ""}`.trim(),
      { code: json.errorCode },
    );
  }
  return json;
}

/**
 * Solve one Turnstile challenge; resolves to the token for
 * `x-captcha-response`.
 *
 * @param {object} opts
 * @param {string} opts.apiKey     CapSolver client key
 * @param {string} opts.websiteURL page the widget lives on (the auth page)
 * @param {string} opts.websiteKey Turnstile site key
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 */
export function solveTurnstile(opts) {
  return solveTurnstileAgainst(API_BASE, opts);
}

/**
 * Same as {@link solveTurnstile} but against an explicit API base.
 *
 * Exists so the polling/error contract can be tested against a local fake
 * server instead of a mocked fetch — a fetch stub returning canned objects
 * would still pass if the polling loop or the errorId check were wrong.
 */
export async function solveTurnstileAgainst(apiBase, {
  apiKey,
  websiteURL,
  websiteKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  firstPollDelayMs = FIRST_POLL_DELAY_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
}) {
  if (!apiKey) throw new CaptchaError("未配置 CAPSOLVER_API_KEY");
  if (!websiteKey) throw new CaptchaError("缺少 Turnstile site key");

  const t0 = Date.now();
  const created = await callApi(apiBase, "/createTask", {
    clientKey: apiKey,
    // ProxyLess: the token is bound to the site key and page, not to the IP
    // that solved it, so it stays valid when the registration itself goes out
    // through a rotating proxy.
    task: { type: "AntiTurnstileTaskProxyLess", websiteURL, websiteKey },
  }, { signal });

  const taskId = created.taskId;
  if (!taskId) throw new CaptchaError("CapSolver 未返回 taskId");

  await sleep(firstPollDelayMs, signal);

  for (;;) {
    if (Date.now() - t0 > timeoutMs) {
      throw new CaptchaError(`CapSolver 求解超时（${Math.round(timeoutMs / 1000)}s）`, {
        code: "TIMEOUT",
      });
    }
    const r = await callApi(apiBase, "/getTaskResult", { clientKey: apiKey, taskId }, { signal });
    if (r.status === "ready") {
      const token = r.solution?.token;
      if (!token) throw new CaptchaError("CapSolver 返回 ready 但没有 token");
      log.debug("Turnstile 求解成功", { ms: Date.now() - t0 });
      return token;
    }
    // "processing" / "idle" — keep waiting. Any other status is unexpected and
    // would otherwise spin until the timeout.
    if (r.status && r.status !== "processing" && r.status !== "idle") {
      throw new CaptchaError(`CapSolver 返回未知状态: ${r.status}`);
    }
    await sleep(pollIntervalMs, signal);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

/** Query the CapSolver account balance — used by the settings "test" button. */
export async function getBalance(apiKey) {
  const r = await callApi(API_BASE, "/getBalance", { clientKey: apiKey });
  return { balance: r.balance, currency: "USD" };
}

/**
 * Test seam: override the solver used by ContextClient.
 *
 * The client calls `solve()` (this indirection) rather than importing
 * solveTurnstile directly, so tests can exercise the 400 → solve → replay path
 * without a CapSolver account. Pass null to restore the real implementation.
 */
let solverOverride = null;
export function __setSolver(fn) {
  solverOverride = fn;
}

/** The solve entry point ContextClient uses. */
export function solve(opts) {
  if (solverOverride) return solverOverride(opts);
  if (opts.mode === "browser") return solveWithBrowserAdapter(opts);
  return solveTurnstile(opts);
}

/**
 * Browser mode. Loaded lazily so deployments on CapSolver never pay to import
 * the CDP machinery, and so a host with no browser only fails if it actually
 * chooses this mode.
 */
async function solveWithBrowserAdapter(opts) {
  const { solveWithBrowser } = await import("./captcha-browser.mjs");
  try {
    return await solveWithBrowser(opts);
  } catch (e) {
    throw new CaptchaError(e.message);
  }
}

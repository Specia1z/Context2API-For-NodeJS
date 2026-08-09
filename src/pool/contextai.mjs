/**
 * context.ai API client: signup, sign-in, bootstrap, key creation, credits.
 *
 * Reliability model — three distinct failure classes, handled differently:
 *
 *   429 rate limit → retry with exponential backoff + jitter. Jitter matters:
 *       N registrations retrying on a deterministic schedule re-synchronise
 *       into waves that keep the upstream limiter tripped.
 *
 *   423 PoW challenge → solve off-thread and retry ONCE per challenge.
 *       Measured 2026-08: never actually issued for a normal signup, so this is
 *       a dormant fallback (see pow.mjs).
 *
 *   4xx/5xx → surfaced as ApiError with the step name attached. Callers need to
 *       distinguish "this account is dead" from "upstream is having a moment";
 *       conflating them either discards good accounts or retries hopeless ones
 *       forever.
 *
 * Every request goes through a per-instance dispatcher so the proxy pool can
 * give each registration its own egress.
 */
import { fetch as undiciFetch } from "undici";
import { retry } from "../core/concurrency.mjs";
import { createLogger } from "../core/logger.mjs";
import * as pow from "./pow.mjs";
import { solve as solveCaptcha, fetchSiteKey, CaptchaError } from "./captcha.mjs";
import { makeDevice } from "./device.mjs";

const log = createLogger("pool.contextai");

const DEFAULT_BASE = "https://workspace.context.ai";

const PATHS = {
  signUp: "/api/auth/sign-up/email",
  verifyEmail: "/api/auth/email-otp/verify-email",
  signIn: "/api/auth/sign-in/email",
  bootstrap: "/api/rpc/onboarding/autoBootstrap",
  createKey: "/api/rpc/apiKey/create",
  checkAccess: "/api/rpc/metering/checkAccess",
};

/**
 * `Origin` is mandatory — upstream returns 403 without it. Learned the hard
 * way in the Go implementation; keep it.
 *
 * The rest mirrors what a real Chrome sends for a same-origin `fetch()` from
 * the sign-up page, captured from an actual browser:
 *
 *   · Sec-Fetch-* describe a same-origin XHR. Their absence marks the request
 *     as not coming from a page at all.
 *   · X-Visitor-Id is the site's own device fingerprint. Its fetch plugin
 *     stamps it on EVERY request, so a request without one looks like no real
 *     browser — and every account we made shared that absence, which clusters
 *     a batch trivially. See device.mjs.
 *   · Sec-CH-UA must agree with User-Agent, and both must agree with the
 *     device's platform. Windows in one header and macOS in another is a
 *     contradiction no real browser produces — worse than omitting both. All
 *     three therefore derive from one device object.
 */
function baseHeaders(base, device) {
  return {
    "Content-Type": "application/json",
    Accept: "*/*",
    // undici defaults to "gzip, deflate" — no br, no zstd. Every current
    // Chrome offers all four, so the short list is a usable tell. Set it
    // explicitly to match.
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Accept-Language": "en-US,en;q=0.9",
    Origin: base,
    Referer: `${base}/sign-up`,
    "User-Agent": device.userAgent,
    "Sec-CH-UA": device.secChUa,
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": device.secChUaPlatform,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "X-Visitor-Id": device.visitorId,
  };
}

/** An upstream error carrying the step that produced it. */
export class ApiError extends Error {
  constructor(step, status, body) {
    super(`${step}: HTTP ${status}${body ? ` — ${String(body).slice(0, 200)}` : ""}`);
    this.name = "ApiError";
    this.step = step;
    this.status = status;
    this.body = body;
  }
}

/**
 * Credentials are permanently bad — the account will never work again.
 * Distinct from a transient failure so callers can mark it `disabled` instead
 * of re-probing it forever.
 */
export function isAccountDead(err) {
  if (!(err instanceof ApiError)) return false;
  // A captcha rejection says nothing about the account — measured 2026-08-09,
  // upstream answers a bad token with 403 VERIFICATION_FAILED. Letting the
  // generic 403 rule below claim it would disable healthy accounts whenever
  // the solver has a bad run.
  if (/VERIFICATION_FAILED|MISSING_RESPONSE|Captcha/i.test(String(err.body || ""))) return false;
  if ([400, 401, 403].includes(err.status)) {
    const b = String(err.body || "");
    return /INVALID_USERNAME_OR_PASSWORD|EMAIL_NOT_VERIFIED|USER_NOT_FOUND/i.test(b) ||
      err.status === 401 || err.status === 403;
  }
  return false;
}

/** Worth retrying: rate limits and server-side faults. */
export function isTransient(err) {
  if (err instanceof ApiError) return err.status === 429 || err.status >= 500;
  // Network-level failures (ECONNRESET, timeouts) are transient by nature.
  return true;
}

export class ContextClient {
  /**
   * @param {{dispatcher?: any, cookies?: string, powEnabled?: boolean,
   *          maxRateLimitRetries?: number, signal?: AbortSignal, baseUrl?: string}} [opts]
   */
  constructor({
    dispatcher, cookies = "", powEnabled = true, maxRateLimitRetries = 5, signal,
    // Injectable so the whole client can be exercised against a local mock —
    // a hardcoded host would make every step here untestable offline.
    baseUrl = DEFAULT_BASE,
    // Rate-limit backoff base. 5s matches what upstream's limiter expects;
    // tests override it so a retry path doesn't cost 10s of wall clock.
    backoffBaseMs = 5000,
    backoffMaxMs = 80_000,
    // Turnstile solving. Absent → captcha-gated steps fail with a message
    // naming the missing setting instead of a bare upstream 400.
    captcha = null,
    // Browser-mode solving needs the proxy as a URL (Chrome takes
    // --proxy-server), not as an undici dispatcher.
    proxyUrl = "",
    // Called before every attempt of a gated step (currently sign-in),
    // retries included. Lives here rather than at the call site because the
    // retry loop is inside this class — spacing only the first attempt let a
    // 429 burst re-trip the limiter indefinitely.
    beforeAttempt = null,
    /** Optional (event, detail) sink for live progress, e.g. captcha solving. */
    onEvent = null,
    /**
     * Device fingerprint. Injectable so a re-login can reuse the device the
     * account originally registered from — an account whose fingerprint
     * changes on every request is its own anomaly.
     */
    device = null,
    /**
     * Optional CaptchaSession. Reuses one browser across solves, which is what
     * makes the second (sign-in) token obtainable — see #solveCaptcha.
     */
    captchaSession = null,
  } = {}) {
    this.base = baseUrl.replace(/\/+$/, "");
    // One device per client, i.e. per account. Sharing a fingerprint across a
    // batch is precisely what makes the batch identifiable as one operator.
    this.device = device ?? makeDevice();
    this.captchaSession = captchaSession;
    this.headers = baseHeaders(this.base, this.device);
    this.dispatcher = dispatcher;
    this.cookies = cookies;
    this.powEnabled = powEnabled;
    this.maxRateLimitRetries = maxRateLimitRetries;
    this.backoffBaseMs = backoffBaseMs;
    this.backoffMaxMs = backoffMaxMs;
    this.signal = signal;
    this.captcha = captcha;
    this.proxyUrl = proxyUrl;
    this.beforeAttempt = beforeAttempt;
    this.onEvent = onEvent;
  }

  /**
   * Obtain a Turnstile token for `x-captcha-response`.
   *
   * Tokens are single-use and short-lived upstream, so nothing is cached here —
   * reusing one across sign-up and sign-in gets both rejected.
   */
  async #solveCaptcha(step) {
    const cfg = this.captcha;
    const mode = cfg?.mode ?? "capsolver";
    if (mode === "off") {
      throw new ApiError(step, 400,
        "上游要求 Cloudflare 人机验证，但求解已关闭 (CAPTCHA_MODE=off)");
    }
    if (mode === "capsolver" && !cfg?.apiKey) {
      throw new ApiError(step, 400,
        "上游要求 Cloudflare 人机验证，但未配置 CAPSOLVER_API_KEY");
    }
    // Prefer the site key the deployment actually advertises; fall back to the
    // configured one so a runtime-config fetch failure isn't fatal.
    const siteKey = (await fetchSiteKey(this.base, { dispatcher: this.dispatcher }))
      ?? cfg.siteKey;
    log.debug("求解 Turnstile 挑战", { step, mode });
    // Surface it to the live log: solving takes ~10s and, before this, the
    // whole pause was invisible — a run waiting on the captcha looked
    // indistinguishable from one that had simply hung.
    this.onEvent?.("captcha", { mode, step });
    const solveStart = Date.now();
    try {
      // A caller-supplied session keeps one browser open across solves.
      // Registration needs two tokens (sign-up, sign-in) and tokens are
      // single-use, so the second must be solved fresh — and doing that in a
      // NEW browser is what failed: measured, the second launch timed out after
      // 120s about 9 seconds after the first succeeded, while one browser
      // solving twice took 3.7s then 2.7s. The profile already holds
      // Cloudflare's clearance state.
      if (this.captchaSession && mode === "browser") {
        const token = await this.captchaSession.solve();
        this.onEvent?.("captcha-ok", { ms: Date.now() - solveStart, reused: true });
        return token;
      }
      const token = await solveCaptcha({
        mode,
        apiKey: cfg.apiKey,
        websiteURL: `${this.base}/sign-up`,
        websiteKey: siteKey,
        timeoutMs: cfg.timeoutMs,
        headless: cfg.headless,
        browserPath: cfg.browserPath,
        // Deliberately NOT this.proxyUrl. A Turnstile token is bound to the
        // site key, not to the IP that solved it (same premise as CapSolver's
        // ProxyLess task type), so the solve does not need the registration's
        // egress. Routing it through the pool actively broke browser mode:
        // Chrome's --proxy-server cannot carry user:pass credentials, so an
        // authenticated proxy silently swallowed every request including the
        // Turnstile script itself — the window opened, sat at "正在完成人机
        // 验证…", and timed out with turnstile === undefined. Measured
        // 2026-08-09: direct 7.6s ✔ / via pool proxy 30s timeout ✖.
        signal: this.signal,
      });
      this.onEvent?.("captcha-ok", { ms: Date.now() - solveStart });
      return token;
    } catch (e) {
      if (e instanceof CaptchaError) throw new ApiError(step, 400, `人机验证失败: ${e.message}`);
      throw e;
    }
  }

  /** Cookie header captured after sign-in — lets credit refresh skip re-auth. */
  sessionCookies() {
    return this.cookies;
  }

  #captureCookies(res) {
    const set = res.headers.getSetCookie?.() ?? [];
    if (!set.length) return;
    const jar = new Map();
    for (const c of this.cookies.split(";")) {
      const [k, ...v] = c.trim().split("=");
      if (k) jar.set(k, v.join("="));
    }
    for (const c of set) {
      const [pair] = c.split(";");
      const [k, ...v] = pair.trim().split("=");
      if (k) jar.set(k, v.join("="));
    }
    this.cookies = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  /**
   * POST JSON with PoW + rate-limit handling.
   *
   * A 429 must NOT consume a PoW attempt and vice versa — they are independent
   * failure modes, and conflating their budgets makes one exhaust the other.
   */
  async #post(step, path, body) {
    let powAttempts = 0;    const maxPow = this.powEnabled ? 3 : 0;
    let captchaAttempts = 0;
    // Two solves per request: one for the initial challenge, one spare for a
    // token that expired while we were backing off a rate limit.
    const maxCaptcha = 2;
    // MUST live outside the retry callback. `headers` is rebuilt on every
    // rate-limit retry, so a token held only in there is silently dropped the
    // moment a 429 lands between solving and succeeding — we would pay for a
    // solve, discard it, and then fail with MISSING_RESPONSE.
    let captchaToken = "";

    return retry(async () => {
      // Applies to retries too — that is the whole point of the hook.
      if (this.beforeAttempt) await this.beforeAttempt(step);
      const headers = { ...this.headers, ...pow.makeHeaders() };
      if (this.cookies) headers.Cookie = this.cookies;
      if (captchaToken) headers["x-captcha-response"] = captchaToken;

      for (;;) {
        const res = await undiciFetch(this.base + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          dispatcher: this.dispatcher,
          signal: this.signal ?? AbortSignal.timeout(60_000),
        });

        // 423: solve the challenge and immediately re-issue with the solution.
        if (res.status === 423) {
          const text = await res.text();
          if (!this.powEnabled) throw new ApiError(step, 423, "PoW 已禁用 (POW_ENABLED=false)");
          const challenge = pow.parseChallenge(res.headers.get("x-pow-challenge"));
          if (!challenge || ++powAttempts > maxPow) {
            throw new ApiError(step, 423, challenge ? "PoW 重试次数用尽" : text);
          }
          log.debug("求解 PoW 挑战", { step, difficulty: challenge.difficulty, attempt: powAttempts });
          const solution = await pow.solve(challenge, { signal: this.signal });
          headers["X-PoW-Solution"] = pow.encodeSolution(solution);
          Object.assign(headers, pow.makeHeaders(), { "X-PoW-Solution": headers["X-PoW-Solution"] });
          continue; // retry inline; doesn't burn a rate-limit attempt
        }

        this.#captureCookies(res);
        const text = await res.text();

        // Turnstile. Upstream distinguishes two cases (measured 2026-08-09):
        //   400 MISSING_RESPONSE    → no token sent (also for an empty string)
        //   403 VERIFICATION_FAILED → token sent, Cloudflare siteverify rejected it
        // The 403 proves upstream really validates against Cloudflare, so a
        // fabricated token is useless. Both warrant one fresh solve: the 403
        // case also covers a token that expired in transit or was replayed.
        const captchaMiss = res.status === 400 && /MISSING_RESPONSE|Missing CAPTCHA/i.test(text);
        const captchaBad = res.status === 403 && /VERIFICATION_FAILED|Captcha/i.test(text);
        if (captchaMiss || captchaBad) {
          if (++captchaAttempts > maxCaptcha) {
            throw new ApiError(step, res.status, `人机验证未通过: ${text.slice(0, 160)}`);
          }
          headers["x-captcha-response"] = captchaToken = await this.#solveCaptcha(step);
          continue; // inline retry; a captcha is not a rate limit
        }

        if (!res.ok) throw new ApiError(step, res.status, text);
        try {
          return text ? JSON.parse(text) : {};
        } catch {
          throw new ApiError(step, res.status, `响应不是合法 JSON: ${text.slice(0, 120)}`);
        }
      }
    }, {
      retries: this.maxRateLimitRetries,
      baseMs: this.backoffBaseMs,
      maxMs: this.backoffMaxMs,
      signal: this.signal,
      // Only back off for rate limits / server faults; a 400 will never succeed.
      shouldRetry: (e) => e instanceof ApiError && (e.status === 429 || e.status >= 500),
      onRetry: ({ attempt, delayMs, error }) =>
        log.warn("上游限流，退避重试", { step, attempt, delayMs, status: error?.status }),
    });
  }

  /** Unwrap the `{json: …}` envelope the RPC endpoints use. */
  static #unwrap(res) {
    return res?.json ?? res;
  }

  async signUp(email, password, name) {
    const r = await this.#post("sign-up", PATHS.signUp, { email, password, name });
    return r?.user ?? r;
  }

  async verifyEmail(email, otp) {
    await this.#post("verify-email", PATHS.verifyEmail, { email, otp });
  }

  async signIn(email, password) {
    const r = await this.#post("sign-in", PATHS.signIn, { email, password });
    return { token: r?.token ?? null, user: r?.user ?? null };
  }

  async bootstrap() {
    const r = ContextClient.#unwrap(await this.#post("bootstrap", PATHS.bootstrap, { json: {} }));
    const out = {
      orgId: r?.orgId ?? r?.organizationId ?? "",
      workspaceId: r?.workspaceId ?? "",
      agentId: r?.agentId ?? "",
    };
    if (!out.agentId) throw new ApiError("bootstrap", 200, `未返回 agentId: ${JSON.stringify(r).slice(0, 200)}`);
    return out;
  }

  async createApiKey(agentId, name) {
    const r = ContextClient.#unwrap(
      await this.#post("create-key", PATHS.createKey, { json: { agentId, name } }),
    );
    const key = r?.key ?? r?.apiKey ?? "";
    if (!key) throw new ApiError("create-key", 200, `未返回 key: ${JSON.stringify(r).slice(0, 200)}`);
    return { key, id: r?.id ?? "" };
  }

  /**
   * Remaining credit balance. Requires an authenticated session.
   *
   * Note `unlimited` is reported by upstream but deliberately ignored: an
   * unlimited org still returns a real balance, and treating it specially would
   * mean inventing a sentinel value that every consumer must then handle.
   */
  async checkCredits(orgId) {
    const r = ContextClient.#unwrap(
      await this.#post("credits", PATHS.checkAccess, { json: { orgId, featureId: "credits" } }),
    );
    const balance = Number(r?.balance);
    if (!Number.isFinite(balance)) {
      throw new ApiError("credits", 200, `余额字段无效: ${JSON.stringify(r).slice(0, 200)}`);
    }
    return balance;
  }
}

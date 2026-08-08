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
 */
function baseHeaders(base) {
  return {
    "Content-Type": "application/json",
    Origin: base,
    Referer: `${base}/sign-up`,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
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
  } = {}) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.headers = baseHeaders(this.base);
    this.dispatcher = dispatcher;
    this.cookies = cookies;
    this.powEnabled = powEnabled;
    this.maxRateLimitRetries = maxRateLimitRetries;
    this.backoffBaseMs = backoffBaseMs;
    this.backoffMaxMs = backoffMaxMs;
    this.signal = signal;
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
    let powAttempts = 0;
    const maxPow = this.powEnabled ? 3 : 0;

    return retry(async () => {
      const headers = { ...this.headers, ...pow.makeHeaders() };
      if (this.cookies) headers.Cookie = this.cookies;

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

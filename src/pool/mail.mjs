/**
 * Disposable-mailbox providers for OTP retrieval.
 *
 * Two backends behind one interface:
 *   cfmail — cloudflare_temp_email (admin JWT per mailbox)
 *   vmail  — VMAIL-style REST API (static X-API-Key)
 *
 * The interface is deliberately tiny: create a mailbox, wait for an OTP. All
 * polling, pagination and OTP extraction is the provider's problem, so the
 * registrar never learns which backend it is talking to.
 *
 * Note OTP is usually SKIPPED entirely (`SKIP_OTP=true`): context.ai does not
 * enforce verification, and unverified accounts still receive full credits and
 * can mint keys. This module matters for the case where that changes.
 */
import { fetch as undiciFetch } from "undici";
import { createLogger } from "../core/logger.mjs";
import { sleep } from "../core/concurrency.mjs";

const log = createLogger("pool.mail");

/**
 * Pull a 6-digit code out of a message.
 *
 * Ordered by confidence: a code adjacent to verification wording is far more
 * likely to be the OTP than the first 6 digits anywhere in the body (which
 * could be a year, an order id, or part of a tracking URL).
 */
export function extractOtp(text) {
  if (!text) return null;
  const patterns = [
    /(?:verification|verify|confirm|security)\s*code[^0-9]{0,20}(\d{6})/i,
    /(?:code|otp|pin)[^0-9]{0,20}(\d{6})/i,
    /(\d{6})\s*(?:is your|is the)/i,
    /<strong[^>]*>\s*(\d{6})\s*<\/strong>/i,
    /\b(\d{6})\b/, // last resort
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[1];
  }
  return null;
}

/** Random local-part for a throwaway address. */
export function randomLocalPart(len = 14) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

/** Pick one element at random. */
function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

class BaseProvider {
  constructor({ baseUrl, domain, dispatcher }) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.domain = domain;
    this.dispatcher = dispatcher;
  }

  /**
   * Longest local-part this provider keeps intact.
   *
   * Callers must generate within it. A provider that silently truncates turns
   * a unique prefix into a colliding one: temporam caps at 8, where 500
   * generated names collided 69 times once cut down — the caller had already
   * checked uniqueness on the full string, so the clash surfaced only as a
   * failed registration.
   */
  get maxLocalLen() {
    return 24;
  }

  async _json(method, path, { headers = {}, body, timeoutMs = 20_000 } = {}) {
    let res;
    try {
      res = await undiciFetch(this.baseUrl + path, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        dispatcher: this.dispatcher,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // undici wraps transport failures as a bare "fetch failed" with the real
      // reason on .cause. Surfacing that verbatim tells an operator nothing
      // about whether the host is wrong, down, or blocked.
      const parts = [];
      for (let e = err, i = 0; e && i < 4; e = e.cause, i++) {
        const bit = e.code || e.message;
        if (bit && bit !== "fetch failed" && !parts.includes(bit)) parts.push(bit);
      }
      throw new Error(`无法连接 ${this.baseUrl}: ${parts.join(": ") || err.message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      // Attach the status so callers can distinguish "this one message is gone"
      // (404, normal for an expiring inbox) from "the service is broken".
      const err = new Error(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 160)}`);
      err.status = res.status;
      throw err;
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`${method} ${path} 返回非 JSON: ${text.slice(0, 120)}`);
    }
  }

  /**
   * Poll until an OTP arrives or the deadline passes.
   *
   * Polling (rather than a webhook) is right here: mailboxes are ephemeral,
   * there is nowhere to receive a callback, and the wait is bounded to seconds.
   */
  async waitForOtp(mailbox, { timeoutMs = 120_000, intervalMs = 3000, signal } = {}) {
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("aborted");
      attempt++;
      try {
        const otp = await this.pollOtp(mailbox);
        if (otp) {
          log.debug("已取得验证码", { address: mailbox.address, attempt });
          return otp;
        }
      } catch (err) {
        // A single failed poll is normal (mailbox not yet provisioned, upstream
        // blip). Only the deadline is fatal.
        log.debug("轮询邮件失败，继续等待", { err: err.message, attempt });
      }
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())), signal);
    }
    throw new Error(`等待验证码超时 (${Math.round(timeoutMs / 1000)}s): ${mailbox.address}`);
  }
}

/** cloudflare_temp_email. Each mailbox gets its own JWT from /api/new_address. */
export class CFMailProvider extends BaseProvider {
  constructor({ baseUrl, adminAuth, domain, dispatcher, randomSubdomain = true }) {
    super({ baseUrl, domain, dispatcher });
    this.adminAuth = adminAuth;
    // Random subdomain per mailbox: addresses then sit on
    // <random>.<domain> instead of all sharing one host, so a batch is not
    // linkable by domain alone. Off only if a deployment lacks the feature.
    this.randomSubdomain = randomSubdomain;
    // Older deployments lack /api/parsed_mails; latch the fallback once we see
    // a 404 rather than paying a failed request on every poll.
    this.useRawFallback = false;
  }

  describe() {
    return `cfmail(${this.baseUrl}, @${this.domain})`;
  }

  async createMailbox(name = randomLocalPart()) {
    // enableRandomSubdomain must be sent explicitly — there is no server-side
    // "always randomise" switch, so omitting it yields a plain
    // name@<domain> address. `domain` stays the BASE domain; the server
    // appends the random label itself.
    const data = await this._json("POST", "/api/new_address", {
      headers: { "x-admin-auth": this.adminAuth },
      body: {
        enablePrefix: false,
        name,
        domain: this.domain,
        enableRandomSubdomain: this.randomSubdomain,
      },
    });
    const jwt = data?.jwt;
    if (!jwt) throw new Error("cfmail 未返回 jwt");
    // Trust the server's address, never a locally reassembled one. With a random
    // subdomain the real address is name@<random>.<domain>, so composing it here
    // would silently produce a mailbox we then poll at the wrong address — and
    // the account would be registered against an inbox we cannot read.
    const address = data?.address || `${name}@${this.domain}`;
    return { address, id: address, token: jwt };
  }

  async pollOtp(mailbox) {
    const auth = { Authorization: `Bearer ${mailbox.token}` };
    let mails;
    if (!this.useRawFallback) {
      try {
        mails = (await this._json("GET", "/api/parsed_mails?limit=20&offset=0", { headers: auth }))?.results;
      } catch (err) {
        if (!/HTTP 404/.test(err.message)) throw err;
        this.useRawFallback = true;
      }
    }
    if (this.useRawFallback) {
      mails = (await this._json("GET", "/api/mails?limit=20&offset=0", { headers: auth }))?.results;
    }
    for (const m of mails ?? []) {
      const otp = extractOtp([m.subject, m.text, m.html, m.raw].filter(Boolean).join("\n"));
      if (otp) return otp;
    }
    return null;
  }
}

/** VMAIL-style REST API. Static X-API-Key; messages need a second fetch for the body. */
export class VMailProvider extends BaseProvider {
  constructor({ baseUrl, apiKey, domain, expiresIn = 0, dispatcher }) {
    // Accept the base with or without the /api/v1 suffix.
    const base = String(baseUrl || "").replace(/\/+$/, "");
    super({ baseUrl: base.endsWith("/api/v1") ? base : `${base}/api/v1`, domain, dispatcher });
    this.apiKey = apiKey;
    this.expiresIn = expiresIn;
    // Message bodies are immutable; re-fetching them each poll is pure waste.
    this.detailCache = new Map();
  }

  describe() {
    return `vmail(${this.baseUrl}${this.domain ? `, @${this.domain}` : ""})`;
  }

  get #auth() {
    return { "X-API-Key": this.apiKey };
  }

  async createMailbox(name = randomLocalPart()) {
    // `localPart` is the field this API honours. It was `name` here, which the
    // server silently ignores — it then invents its own address
    // (`dark-bird-806@…`), so every requested prefix was discarded. Probed all
    // the plausible spellings against the live endpoint; only `localPart`
    // round-trips the value we ask for.
    const body = { localPart: name };
    if (this.domain) body.domain = this.domain;
    if (this.expiresIn > 0) body.expiresIn = this.expiresIn;
    const data = (await this._json("POST", "/mailboxes", { headers: this.#auth, body }))?.data;
    if (!data?.id) throw new Error("vmail 未返回 mailbox id");
    return { address: data.address ?? `${name}@${this.domain}`, id: data.id, token: "" };
  }

  async pollOtp(mailbox) {
    const list = (await this._json(
      "GET", `/mailboxes/${encodeURIComponent(mailbox.id)}/messages?page=1&limit=20&sort=desc`,
      { headers: this.#auth },
    ))?.data ?? [];

    for (const item of list) {
      // Subject/preview often carry the code — avoids a detail fetch entirely.
      const quick = extractOtp([item.subject, item.preview].filter(Boolean).join("\n"));
      if (quick) return quick;

      let detail = this.detailCache.get(item.id);
      if (!detail) {
        detail = (await this._json(
          "GET", `/mailboxes/${encodeURIComponent(mailbox.id)}/messages/${encodeURIComponent(item.id)}`,
          { headers: this.#auth },
        ))?.data;
        if (detail) this.detailCache.set(item.id, detail);
      }
      const otp = extractOtp([detail?.subject, detail?.text, detail?.html].filter(Boolean).join("\n"));
      if (otp) return otp;
    }
    return null;
  }
}

/** temporam.com — public disposable mailbox, no credentials required. */
export const TEMPORAM_BASE = "https://temporam.com";

/**
 * How far back to ask for messages. The service only retains mail for ~10
 * minutes, so a wider window costs nothing and tolerates clock skew between
 * this host and theirs — a slightly fast local clock with a narrow window would
 * filter out the very message we are waiting for.
 */
const TEMPORAM_SINCE_MINUTES = 15;

/** Cap detail fetches per poll so one round cannot fan out over a full inbox. */
const MAX_HYDRATE_PER_POLL = 5;

/**
 * temporam.com backend.
 *
 * Reverse-engineered from the site's frontend; three endpoints, all public:
 *   GET /api/domains                       → available receiving domains
 *   GET /api/emails?email=&since=&limit=   → inbox for one address
 *   GET /api/emails/{id}                   → one message, with full content
 *
 * Responses share an envelope: {code, error, data} (+ meta on lists).
 *
 * Three behaviours that differ from the other providers:
 *
 *  1. There is NO "create mailbox" call. The frontend invents an address
 *     locally and the server only materialises it when mail arrives. So
 *     createMailbox does no I/O at all.
 *
 *  2. The LIST already carries `summary` (~200 chars of plain text), and the
 *     OTP is normally inside it. Scanning summaries first means the common case
 *     costs one request instead of one-per-message.
 *
 *  3. Messages are retained for only ~10 minutes. A 404 on detail is therefore
 *     expected housekeeping, not an error.
 */
export class TemporamProvider extends BaseProvider {
  constructor({ baseUrl, domain, dispatcher } = {}) {
    super({ baseUrl: baseUrl || TEMPORAM_BASE, domain: String(domain || "").replace(/^@/, ""), dispatcher });
    this._domains = [];
  }

  describe() {
    return `temporam(${this.baseUrl}, @${this.domain || "自动选择"})`;
  }

  /** This provider hard-truncates the local-part to 8 characters. */
  get maxLocalLen() {
    return 8;
  }

  get #headers() {
    // Mimic the site's own requests. Not currently enforced, but a public
    // endpoint can start filtering on these at any time.
    return {
      Accept: "application/json",
      Referer: `${this.baseUrl}/zh`,
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
    };
  }

  /** GET and unwrap the {code, error, data} envelope. */
  async #get(path) {
    const payload = await this._json("GET", path, { headers: this.#headers });
    // HTTP 200 with error:true is a real failure mode here, so the envelope
    // must be checked separately from the status code.
    if (payload?.error) throw new Error(`temporam: ${payload.message || "未知错误"}`);
    return payload?.data;
  }

  /** Available receiving domains, cached — this never changes mid-run. */
  async listDomains() {
    if (this._domains.length) return this._domains;
    const data = await this.#get("/api/domains");
    const domains = (data ?? []).map((d) => d?.domain).filter(Boolean);
    if (!domains.length) throw new Error("temporam 未返回任何可用域名");
    this._domains = domains;
    return domains;
  }

  /**
   * Invent an address locally (no request).
   *
   * With no domain configured, one is picked at random from the available list,
   * which also spreads registrations across domains instead of hammering one.
   */
  async createMailbox(name = randomLocalPart(8)) {
    const domain = this.domain || pickRandom(await this.listDomains());
    const local = String(name || "").slice(0, 8) || randomLocalPart(8);
    return { address: `${local}@${domain}`, id: `${local}@${domain}`, token: "" };
  }

  async pollOtp(mailbox) {
    const since = new Date(Date.now() - TEMPORAM_SINCE_MINUTES * 60_000)
      .toISOString()
      .replace(/\.\d+Z$/, ".000Z");
    const rows = (await this.#get(
      `/api/emails?email=${encodeURIComponent(mailbox.address)}&since=${since}&limit=50`,
    ) ?? []).filter((r) => r && r.id);

    // Pass 1: summaries only. The OTP is usually here, and stopping at the
    // first hit avoids fetching bodies we would never have needed.
    for (const row of rows) {
      const otp = extractOtp([row.subject, row.summary].filter(Boolean).join("\n"));
      if (otp) return otp;
    }

    // Pass 2: summaries are truncated at ~200 chars, so fall back to full
    // bodies for the newest few. Bounded per poll — the next tick continues.
    for (const row of rows.slice(0, MAX_HYDRATE_PER_POLL)) {
      let body;
      try {
        body = await this.#get(`/api/emails/${encodeURIComponent(row.id)}`);
      } catch (err) {
        // 404 = retention window expired. Expected, not an error.
        if (err?.status === 404) continue;
        throw err;
      }
      const otp = extractOtp([body?.subject, body?.content, body?.text].filter(Boolean).join("\n"));
      if (otp) return otp;
    }
    return null;
  }
}

/**
 * Build the configured provider.
 * Throws on incomplete config so a broken mail setup fails at startup rather
 * than at the first registration attempt.
 */
export function createMailProvider(cfg, { dispatcher } = {}) {
  const { provider, baseUrl, adminAuth, apiKey, domain, expiresIn, randomSubdomain } = cfg;

  // temporam is a public service: no credentials, and the base URL defaults to
  // the official site, so it works with an entirely empty configuration.
  if (provider === "temporam") {
    return new TemporamProvider({ baseUrl: baseUrl || TEMPORAM_BASE, domain, dispatcher });
  }

  if (!baseUrl) throw new Error("邮箱服务未配置: 缺少 MAIL_BASE_URL");

  if (provider === "vmail") {
    if (!apiKey) throw new Error("vmail 需要 MAIL_API_KEY");
    return new VMailProvider({ baseUrl, apiKey, domain, expiresIn, dispatcher });
  }
  if (!adminAuth) throw new Error("cfmail 需要 MAIL_ADMIN_AUTH");
  if (!domain) throw new Error("cfmail 需要 MAIL_DOMAIN");
  return new CFMailProvider({
    baseUrl, adminAuth, domain, dispatcher,
    // Default on: without it every mailbox shares one host, which makes a
    // batch linkable by domain alone.
    randomSubdomain: randomSubdomain !== false,
  });
}

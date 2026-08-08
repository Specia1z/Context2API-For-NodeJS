/**
 * Proxy pool: rotation, health checking, and per-request dispatchers.
 *
 * Replaces the Go `egress` package. What changed and why:
 *
 *   - WARP/WireGuard is GONE. 623 lines of in-process userspace WireGuard that
 *     the deployment never enabled (`egress_mode=direct`). Removed rather than
 *     ported; use a real SOCKS/HTTP proxy instead.
 *
 *   - Rotation now SKIPS FAILING PROXIES. The Go version round-robined blindly:
 *     a 429 or a dead proxy did not advance the cursor, so every Nth
 *     registration kept hitting the same broken exit. Here a failure puts that
 *     proxy in timed cooldown and rotation walks past it.
 *
 *   - Health state is PERSISTED (`proxies` table) instead of living in memory
 *     and a settings string, so check results survive a restart.
 *
 *   - Health checks run PERIODICALLY, not only when a human clicks a button.
 *
 * IMPORTANT implementation note: Node's global `fetch` rejects the `dispatcher`
 * option (`UND_ERR_INVALID_ARG`). Per-request proxying requires undici's own
 * `fetch`, which is why this module re-exports one instead of letting callers
 * use the global. Getting this wrong fails at runtime, not at import.
 */
import { fetch as undiciFetch, Agent, ProxyAgent, Socks5ProxyAgent } from "undici";
import { ProxyState } from "./store.mjs";

/** Where to probe from; returns the caller's egress IP as `ip=…`. */
const PROBE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
const PROBE_TIMEOUT_MS = 12_000;

/** Shared tuning for every dispatcher we build. */
const keepAliveTimeout = 30_000;
const keepAliveMaxTimeout = 90_000;
const AGENT_OPTS = {
  connect: { timeout: 15_000 },
  keepAliveTimeout,
  keepAliveMaxTimeout,
};

/** Strip credentials from a proxy URL so it's safe to log or show in the UI. */
export function redact(url) {
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "";
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** Parse a comma/newline separated proxy list into unique trimmed entries. */
export function parseList(text) {
  if (!text) return [];
  const seen = new Set();
  const out = [];
  for (const raw of String(text).split(/[,\n\r]+/)) {
    const s = raw.trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/**
 * Validate a proxy URL and report why it's unusable.
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function validate(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: `无法解析的 URL: ${redact(url)}` };
  }
  const scheme = u.protocol.replace(":", "");
  if (!["http", "https", "socks5", "socks5h", "socks4"].includes(scheme)) {
    return { ok: false, reason: `不支持的协议 ${scheme}(支持 http/https/socks4/socks5)` };
  }
  if (!u.hostname) return { ok: false, reason: "缺少主机名" };
  return { ok: true };
}

/**
 * Build an undici Dispatcher for a proxy URL (null = direct connection).
 *
 * Both branches use undici's own agents. A previous attempt bridged
 * `socks-proxy-agent` in via `new Agent({connect: socksAgent})` — undici expects
 * a *connect function* there, silently ignored the http.Agent, and sent every
 * request DIRECT. A dead proxy then health-checked as "alive" (it was really
 * the host's own connection succeeding), which is worse than no proxy at all:
 * registrations believed they were rotating exits while all sharing one IP.
 *
 * Verified: both agents surface ECONNREFUSED for an unreachable proxy.
 */
export function dispatcherFor(url) {
  if (!url) return new Agent(AGENT_OPTS);
  const scheme = new URL(url).protocol.replace(":", "");
  if (scheme.startsWith("socks")) {
    // Node flags SOCKS5 support as experimental; it is the only in-tree option
    // that actually routes (see above). Two call-shape traps here:
    //   1. the URL is POSITIONAL (passing `{uri}` like ProxyAgent throws
    //      "Proxy URL must use socks5:// protocol" — reads like a bad proxy);
    //   2. it builds its own connector, so forwarding our `connect` option
    //      breaks it with "this[kConnector] is not a function" at request time.
    // Hence only the keep-alive knobs are shared.
    return new Socks5ProxyAgent(url, { keepAliveTimeout, keepAliveMaxTimeout });
  }
  return new ProxyAgent({ ...AGENT_OPTS, uri: url });
}

/**
 * Pull a useful message out of a fetch failure.
 *
 * undici wraps transport errors as a bare `TypeError: fetch failed` with the
 * real reason on `.cause` (sometimes nested another level for proxy CONNECT
 * failures). Surfacing "fetch failed" to the UI tells an operator nothing about
 * whether the proxy is refusing, timing out, or rejecting credentials.
 */
function describeFetchError(e) {
  const parts = [];
  for (let cur = e, depth = 0; cur && depth < 4; cur = cur.cause, depth++) {
    const bit = cur.code || cur.message;
    if (bit && !parts.includes(bit) && bit !== "fetch failed") parts.push(bit);
  }
  return parts.join(": ") || e?.message || String(e);
}

/**
 * A rotating, self-healing pool of egress proxies.
 *
 * Rotation is round-robin over the *usable* set (enabled, not dead, not in
 * cooldown). With no usable proxies it falls back to a direct connection rather
 * than stalling — registration failing outright is worse than registering from
 * the host IP, and the caller is told via `describe()`.
 */
export class ProxyPool {
  /**
   * @param {import('./store.mjs').Store} store
   * @param {{enabled?: boolean, cooldownSec?: number, maxCooldownSec?: number,
   *          maxFailures?: number, log?: (s:string)=>void}} [opts]
   */
  constructor(store, {
    enabled = false,
    cooldownSec = 120,
    // Ceiling for the exponential backoff. Beyond ~30 min the proxy is either
    // fixed or gone, and waiting longer only delays discovering which.
    maxCooldownSec = 1800,
    // Consecutive failures before a proxy is disabled outright. 0 disables the
    // auto-disable behaviour.
    maxFailures = 5,
    log = () => {},
  } = {}) {
    this.store = store;
    this.enabled = enabled;
    this.cooldownSec = cooldownSec;
    this.maxCooldownSec = maxCooldownSec;
    this.maxFailures = maxFailures;
    this.log = log;
    this.cursor = 0;
    /** @type {Map<number, import('undici').Dispatcher>} id → dispatcher */
    this.dispatchers = new Map();
    this.directDispatcher = new Agent(AGENT_OPTS);
  }

  setEnabled(on) {
    this.enabled = !!on;
  }

  /** Replace the whole proxy list. Unknown URLs are added, missing ones dropped. */
  replaceAll(urls) {
    const wanted = new Set(urls);
    for (const u of urls) {
      const v = validate(u);
      if (!v.ok) throw new Error(v.reason);
    }
    const existing = this.store.listProxies();
    for (const p of existing) {
      if (!wanted.has(p.url)) {
        this.store.deleteProxy(p.id);
        this.#dropDispatcher(p.id);
      }
    }
    for (const u of urls) this.store.addProxy(u);
    return this.store.listProxies();
  }

  add(url) {
    const v = validate(url);
    if (!v.ok) throw new Error(v.reason);
    return this.store.addProxy(url);
  }

  remove(id) {
    this.#dropDispatcher(id);
    return this.store.deleteProxy(id);
  }

  #dropDispatcher(id) {
    const d = this.dispatchers.get(id);
    if (d) {
      d.close?.().catch(() => {});
      this.dispatchers.delete(id);
    }
  }

  #dispatcherFor(proxy) {
    let d = this.dispatchers.get(proxy.id);
    if (!d) {
      d = dispatcherFor(proxy.url);
      this.dispatchers.set(proxy.id, d);
    }
    return d;
  }

  /**
   * Pick the next egress.
   *
   * @returns {{proxy: object|null, dispatcher: import('undici').Dispatcher, label: string}}
   *   `proxy` is null for a direct connection.
   */
  next() {
    if (!this.enabled) {
      return { proxy: null, dispatcher: this.directDispatcher, label: "direct" };
    }
    const usable = this.store.listProxies({ onlyUsable: true });

    if (usable.length === 0) {
      // Every proxy is cooling (or none is configured). Falling back to a
      // direct connection here would push every registration out of the host's
      // own IP — exactly what the pool exists to prevent, and the fastest way
      // to get that IP flagged. Instead, reuse whichever proxy recovers
      // soonest: it may already be working, and even if it is still limited,
      // the blast radius is one proxy rather than the host identity.
      const recovering = this.store.nextRecoveringProxy();
      if (recovering) {
        this.log(`[proxy] 全部冷却中，改用最早恢复的 ${redact(recovering.url)}`);
        return {
          proxy: recovering,
          dispatcher: this.#dispatcherFor(recovering),
          label: `${redact(recovering.url)}(冷却中)`,
        };
      }
      // Genuinely nothing configured (or all dead/disabled) → direct is the
      // only option left. Surfaced via describe() and the logs.
      return { proxy: null, dispatcher: this.directDispatcher, label: "direct(无可用代理)" };
    }

    const p = usable[this.cursor % usable.length];
    this.cursor = (this.cursor + 1) % usable.length;
    return { proxy: p, dispatcher: this.#dispatcherFor(p), label: redact(p.url) };
  }

  /**
   * Report the outcome of a request made through `proxy`.
   *
   * Cooldown grows exponentially with the consecutive-failure streak:
   *
   *   1st failure → base          (e.g. 120s — likely a transient blip)
   *   2nd         → base × 2
   *   3rd         → base × 4 … capped at maxCooldownSec
   *
   * A flat cooldown means a permanently broken proxy rejoins the rotation on a
   * fixed cycle forever, burning one real registration attempt every time.
   * Backing off turns that into a rapidly shrinking cost while still allowing
   * recovery. Any success resets the streak, so a proxy that merely hit a rate
   * limit is not punished for its history.
   *
   * After `maxFailures` consecutive failures the proxy is disabled outright:
   * at that point it is not "slow", it is broken, and an operator should look
   * at it rather than have the pool keep retrying forever.
   */
  report(proxy, ok) {
    if (!proxy) return;
    if (ok) {
      this.store.recordProxyResult(proxy.id, true);
      return;
    }
    const streak = this.store.recordProxyResult(proxy.id, false, this.#cooldownFor(proxy));
    const waited = this.#cooldownFor({ consecutive_failures: streak - 1 });

    if (this.maxFailures > 0 && streak >= this.maxFailures) {
      // Only announce the transition. A disabled proxy can still be reported
      // against by requests already in flight, and repeating the line for each
      // of them buries the actual event in noise.
      if (proxy.enabled) {
        this.store.setProxyEnabled(proxy.id, false);
        this.log(`[proxy] ${redact(proxy.url)} 连续失败 ${streak} 次，已自动停用`);
        this.#dropDispatcher(proxy.id);
      }
      return;
    }
    this.log(`[proxy] ${redact(proxy.url)} 失败(第 ${streak} 次)，冷却 ${waited}s`);
  }

  /** Exponential backoff from the current failure streak, capped. */
  #cooldownFor(proxy) {
    const streak = Math.max(0, proxy?.consecutive_failures ?? 0);
    return Math.min(this.maxCooldownSec, this.cooldownSec * 2 ** streak);
  }

  /**
   * Clear cooldowns so proxies re-enter the rotation immediately.
   * @param {number|null} id  a single proxy, or null for all
   */
  resetCooldown(id = null) {
    const n = this.store.clearProxyCooldown(id);
    if (n) this.log(`[proxy] 已重置 ${n} 个代理的冷却状态`);
    return n;
  }

  /**
   * Probe one proxy and persist the verdict.
   * @returns {Promise<{ok: boolean, exitIp: string, latencyMs: number, error: string}>}
   */
  async check(proxy) {
    const started = Date.now();
    try {
      const res = await undiciFetch(PROBE_URL, {
        dispatcher: this.#dispatcherFor(proxy),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.text();
      const exitIp = body.match(/^ip=(.*)$/m)?.[1] ?? "";
      const latencyMs = Date.now() - started;
      this.store.recordProxyCheck(proxy.id, { state: ProxyState.ALIVE, exitIp, latencyMs });
      return { ok: true, exitIp, latencyMs, error: "" };
    } catch (e) {
      const error = describeFetchError(e);
      this.store.recordProxyCheck(proxy.id, {
        state: ProxyState.DEAD,
        latencyMs: Date.now() - started,
        error,
      });
      return { ok: false, exitIp: "", latencyMs: Date.now() - started, error };
    }
  }

  /** Probe every proxy concurrently (bounded). */
  async checkAll({ concurrency = 10 } = {}) {
    const all = this.store.listProxies();
    const results = [];
    for (let i = 0; i < all.length; i += concurrency) {
      const batch = all.slice(i, i + concurrency);
      const rs = await Promise.all(
        batch.map(async (p) => ({ id: p.id, url: redact(p.url), ...(await this.check(p)) })),
      );
      results.push(...rs);
    }
    const alive = results.filter((r) => r.ok).length;
    this.log(`[proxy] 健康检查完成: ${alive}/${results.length} 可用`);
    return { total: results.length, alive, results };
  }

  /** Remove every proxy that last checked as dead. */
  pruneDead() {
    const n = this.store.deleteDeadProxies();
    if (n) this.log(`[proxy] 清理 ${n} 个失效代理`);
    return n;
  }

  /** One-line status for logs and the settings UI. */
  describe() {
    if (!this.enabled) return "直连";
    const all = this.store.listProxies();
    const usable = this.store.listProxies({ onlyUsable: true });
    if (all.length === 0) return "代理模式(未配置代理 → 直连)";
    return `代理模式(${usable.length}/${all.length} 可用)`;
  }

  /** Release every pooled connection. */
  async close() {
    const ds = [...this.dispatchers.values(), this.directDispatcher];
    this.dispatchers.clear();
    await Promise.allSettled(ds.map((d) => d.close?.()));
  }
}

/** undici's fetch — the global one silently rejects `dispatcher`. */
export { undiciFetch as fetch };

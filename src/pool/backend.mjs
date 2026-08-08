/**
 * Key-source backends for the relay.
 *
 * The relay needs three things from a key source:
 *   1. the current usable keys (+ credits, for credit-aware routing)
 *   2. somewhere to report a key that just failed
 *   3. somewhere to push usage counters
 *
 * Two implementations satisfy that:
 *
 *   RemoteBackend   — HTTP to a separate pool service (the existing topology).
 *   EmbeddedBackend — direct calls into an in-process PoolService.
 *
 * Why the embedded path is worth having:
 *
 *   - No 60-second staleness window. Remote mode polls; a key registered at
 *     t=0 is invisible until the next tick, and a key disabled at t=0 keeps
 *     being dispatched until then. Embedded sees the store's own invalidation
 *     immediately.
 *   - No masked-key round trip. Remote usage ingest is keyed by a 12-char
 *     masked string that TWO codebases must derive identically forever; drift
 *     silently orphans every usage row. Embedded passes account ids.
 *   - No serialization, no sockets, no auth token for talking to yourself.
 *
 * Both are behind one interface so `gateway.mjs` never branches on topology,
 * and so remote mode stays a first-class deployment rather than a legacy path.
 */
import { createLogger } from "../core/logger.mjs";

const log = createLogger("keysource");

/**
 * @typedef {object} KeyBackend
 * @property {() => Array<{key: string, credits?: number}>|Promise<...>} fetchKeys
 * @property {(key: string, reason: string) => void|Promise<void>} reportBadKey
 * @property {(payload: object) => void|Promise<void>} pushUsage
 * @property {() => string} describe
 */

/** Talks to a standalone pool service over HTTP. */
export class RemoteBackend {
  constructor({ url, token, timeoutMs = 10_000 }) {
    this.url = String(url || "").replace(/\/+$/, "");
    this.token = token || "";
    this.timeoutMs = timeoutMs;
  }

  get #headers() {
    return {
      "Content-Type": "application/json",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  describe() {
    return `remote(${this.url})`;
  }

  async fetchKeys() {
    const res = await fetch(`${this.url}/api/keys?format=detail`, {
      headers: this.#headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (Array.isArray(data?.keys) && (data.keys.length === 0 || typeof data.keys[0] === "object")) {
        return data.keys.filter((r) => r?.key);
      }
    }
    // Fall back for an older pool build that predates format=detail. No credit
    // data, so routing degrades to round-robin rather than failing outright.
    const plain = await fetch(`${this.url}/api/keys?format=plain`, {
      headers: this.#headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!plain.ok) throw new Error(`HTTP ${plain.status}`);
    const text = await plain.text();
    return text.split(/[\n,]/).map((k) => k.trim()).filter(Boolean).map((key) => ({ key }));
  }

  reportBadKey(key, reason) {
    // Fire-and-forget: the pool's own refresh timer is the backstop, and a
    // failed report must never slow down or fail the user's request.
    fetch(`${this.url}/api/keys/report`, {
      method: "POST",
      headers: this.#headers,
      body: JSON.stringify({ key, reason: String(reason || "") }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }

  async pushUsage(payload) {
    const res = await fetch(`${this.url}/api/usage/ingest`, {
      method: "POST",
      headers: this.#headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
}

/** Calls an in-process PoolService directly. */
export class EmbeddedBackend {
  /** @param {import('./service.mjs').PoolService} service */
  constructor(service) {
    this.service = service;
  }

  describe() {
    return `embedded(${this.service.config.pool.dbPath})`;
  }

  /**
   * Synchronous by nature — this reads the snapshot the view already keeps
   * warm, so it costs a Map lookup rather than a query or a round trip.
   */
  fetchKeys() {
    return this.service.view.keyCredits();
  }

  reportBadKey(key, reason) {
    // Deliberately not awaited: the caller is on a request path. Errors are
    // logged rather than propagated, matching remote-mode semantics.
    Promise.resolve()
      .then(() => this.service.reportBadKey(key, reason))
      .catch((err) => log.warn("上报失效 key 失败", { err }));
  }

  pushUsage(payload) {
    return this.service.ingestUsage(payload);
  }
}

/**
 * Pick a backend from config.
 * @returns {KeyBackend|null} null when the relay runs on static keys only
 */
export function createBackend({ config, poolService }) {
  if (poolService) return new EmbeddedBackend(poolService);
  if (config.pool.url) {
    return new RemoteBackend({ url: config.pool.url, token: config.pool.token });
  }
  return null;
}

/**
 * Read-optimised view over the Store.
 *
 * The Store is deliberately a thin, synchronous SQLite wrapper. This wraps it
 * with the snapshot layer so hot reads never touch the DB on the request path,
 * and centralises invalidation so writers can't forget which caches a mutation
 * affects.
 *
 * Measured justification (10k accounts, 1 ms heartbeat, 50 concurrent reads):
 *
 *   direct Store reads : p95 event-loop lag 440 ms
 *   through this view  : p95 event-loop lag  15 ms  (baseline)
 *
 * Writes go STRAIGHT to SQLite — measured at 0.03 ms/op, they are nowhere near
 * being a bottleneck, and buffering them would risk losing credit decrements on
 * a crash for no throughput that we need.
 */
import { SnapshotSet } from "../core/snapshot.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.view");

/** Caches that any account mutation can invalidate. */
const ACCOUNT_VIEWS = ["activeKeys", "keyCredits", "stats"];

export class PoolView {
  /**
   * @param {import('./store.mjs').Store} store
   * @param {{minCredits?: number, ttlMs?: number}} [opts]
   */
  constructor(store, { minCredits = 5, ttlMs = 5000 } = {}) {
    this.store = store;
    this.minCredits = minCredits;
    this.views = new SnapshotSet();

    this.views.define("activeKeys", () => store.activeKeys(this.minCredits), { ttlMs });
    this.views.define("keyCredits", () => store.activeKeyCredits(this.minCredits), { ttlMs });
    this.views.define("stats", () => store.stats(), { ttlMs });

    // Invalidate automatically on ANY account write, wherever it came from.
    //
    // Registration, credit refresh and the relay's bad-key callback all write
    // through the store directly from different modules. Requiring each of them
    // to remember `view.invalidate()` was already wrong in practice: a batch
    // registration completed successfully while `stats()` kept reporting an
    // empty pool for the whole TTL.
    this.unsubscribe = store.onMutate(() => this.views.invalidate(ACCOUNT_VIEWS));
  }

  // ---------- hot reads (never hit SQLite) ----------

  /** @returns {string[]} usable ctx_ keys */
  activeKeys() {
    return this.views.get("activeKeys").get();
  }

  /** @returns {Array<{key: string, credits: number}>} */
  keyCredits() {
    return this.views.get("keyCredits").get();
  }

  stats() {
    return this.views.get("stats").get();
  }

  // ---------- writes (direct, then invalidate) ----------

  /**
   * Apply a mutation and drop the affected caches.
   *
   * Routing every account write through here is what keeps invalidation
   * correct: a caller cannot add a new write path and forget that it changes
   * the key list, the credit total AND the stats.
   */
  mutate(fn) {
    const out = fn(this.store);
    this.views.invalidate(ACCOUNT_VIEWS);
    return out;
  }

  setCredits(id, credits) {
    return this.mutate((s) => s.setCredits(id, credits));
  }

  setStatus(id, status, error) {
    return this.mutate((s) => s.setStatus(id, status, error));
  }

  setStatusByKey(key, status, error) {
    return this.mutate((s) => s.setStatusByKey(key, status, error));
  }

  /**
   * Record that a key was dispatched.
   *
   * Deliberately does NOT invalidate: `last_used_at` feeds diagnostics and LRU,
   * not the key list or balances. Invalidating here would blow the cache on
   * every single request and reinstate the 440 ms stall this class exists to
   * prevent.
   */
  touchKey(key) {
    this.store.touchKey(key);
  }

  /** Change the export floor (runtime-tunable) and refresh dependent views. */
  setMinCredits(n) {
    this.minCredits = Math.max(0, n | 0);
    this.views.invalidate(["activeKeys", "keyCredits"]);
    return this.minCredits;
  }

  /**
   * Pre-serialized JSON for the key endpoints.
   *
   * Measured at 10k accounts: the snapshot lookup is ~3 microseconds, but
   * JSON.stringify of the 0.58 MB detail payload costs ~3.7 ms — a thousand
   * times more, and it was being paid on EVERY request. Under concurrency that
   * CPU time is what capped /api/keys?format=detail at ~170 rps with a 1.2 s
   * p99.
   *
   * The rows only change when the pool changes, so the serialized string is
   * cached against the snapshot's generation counter and reused verbatim.
   * Callers send it with res.type("json").send(str) to skip Express's own
   * serialization too.
   */
  keysJson(format) {
    const snap = this.views.get(format === "detail" ? "keyCredits" : "activeKeys");
    // Read the rows FIRST. `generation` only advances inside the snapshot's
    // reload, so checking it before calling get() compares against the stale
    // pre-invalidation value — the cached string would then survive a pool
    // change and serve a key list that no longer exists. (Caught in testing:
    // adding an account kept returning the old count.)
    const rows = format === "detail" ? this.keyCredits() : this.activeKeys();

    const cache = (this._json ??= {});
    const entry = cache[format];
    if (entry && entry.generation === snap.generation) return entry.body;

    const body = format === "plain"
      ? rows.join("\n")
      : format === "env"
        ? `CONTEXT_API_KEY=${rows.join(",")}\n`
        : JSON.stringify({ keys: rows, count: rows.length });
    cache[format] = { generation: snap.generation, body };
    return body;
  }

  /**
   * Warm every cache. Called on a ticker so requests hit a fresh snapshot
   * instead of one request paying the reload cost for everyone.
   */
  warm() {
    for (const name of ACCOUNT_VIEWS) {
      try {
        this.views.get(name).refreshNow();
      } catch (err) {
        log.warn(`预热 ${name} 失败`, { err });
      }
    }
  }

  cacheStats() {
    return this.views.stats();
  }
}

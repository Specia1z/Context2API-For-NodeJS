/**
 * Snapshot cache — keeps synchronous SQLite off the request path.
 *
 * WHY THIS EXISTS (measured, not assumed):
 *
 *   `node:sqlite` is synchronous. At 10k accounts a single `activeKeyCredits()`
 *   costs 7-9 ms of pure blocking. Doing that once per request does not slow
 *   requests down — it stops the entire event loop, so every OTHER in-flight
 *   request stalls too. Benchmarked with a 1 ms heartbeat:
 *
 *     50 concurrent requests, read-per-request : p95 lag 440 ms
 *     50 concurrent requests, served from here : p95 lag  15 ms  (= baseline)
 *
 *   The read still happens; it just happens ONCE per interval instead of once
 *   per request, so its cost is amortised across every request in that window
 *   rather than multiplied by them.
 *
 * Design constraints this satisfies:
 *
 *   - Reads are O(1) and never touch the DB.
 *   - Refresh is lazy: a snapshot nobody reads is never recomputed, so adding a
 *     cache for a rarely-used view costs nothing.
 *   - A stale-but-serving cache beats a failing one: if a refresh throws, the
 *     previous value keeps being served and the error is logged. Key lookup
 *     failing would take the relay down; serving 30-second-old credit figures
 *     would not.
 *   - Writers call `invalidate()` so a mutation is visible immediately instead
 *     of waiting out the TTL.
 */
import { createLogger } from "./logger.mjs";

const log = createLogger("cache");

export class Snapshot {
  /**
   * @param {string}   name    for logs/metrics
   * @param {() => T}  loader  synchronous producer (a SQLite query)
   * @param {{ttlMs?: number}} [opts]
   * @template T
   */
  constructor(name, loader, { ttlMs = 5000 } = {}) {
    this.name = name;
    this.loader = loader;
    this.ttlMs = ttlMs;
    this.value = undefined;
    this.loadedAt = 0;
    this.generation = 0;
    this.hits = 0;
    this.misses = 0;
  }

  /** Current value, refreshing only if the TTL has expired. */
  get() {
    const now = Date.now();
    if (this.value !== undefined && now - this.loadedAt < this.ttlMs) {
      this.hits++;
      return this.value;
    }
    return this.#refresh(now);
  }

  #refresh(now) {
    try {
      const next = this.loader();
      this.value = next;
      this.loadedAt = now;
      this.generation++;
      this.misses++;
      return next;
    } catch (err) {
      // Serve stale rather than fail. A transient DB error must not become a
      // request error when we already hold a usable answer.
      if (this.value !== undefined) {
        log.warn(`${this.name} 刷新失败，继续使用旧快照`, { err, ageMs: now - this.loadedAt });
        return this.value;
      }
      throw err;
    }
  }

  /** Force the next `get()` to reload (call after a write). */
  invalidate() {
    this.loadedAt = 0;
  }

  /** Recompute now, e.g. from a background ticker to keep reads always-warm. */
  refreshNow() {
    return this.#refresh(Date.now());
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      name: this.name,
      ageMs: this.value === undefined ? null : Date.now() - this.loadedAt,
      generation: this.generation,
      hits: this.hits,
      misses: this.misses,
      hitRate: total ? +((this.hits / total) * 100).toFixed(1) : 0,
    };
  }
}

/**
 * A named group of snapshots sharing one lifecycle.
 *
 * Grouping matters because invalidation is cross-cutting: registering an
 * account changes the key list, the credit total AND the stats. Letting each
 * writer remember which caches to poke is how caches go stale in production.
 */
export class SnapshotSet {
  constructor() {
    /** @type {Map<string, Snapshot>} */
    this.snapshots = new Map();
  }

  define(name, loader, opts) {
    const s = new Snapshot(name, loader, opts);
    this.snapshots.set(name, s);
    return s;
  }

  get(name) {
    return this.snapshots.get(name);
  }

  /** Invalidate everything (default) or a named subset. */
  invalidate(names = null) {
    for (const [name, s] of this.snapshots) {
      if (!names || names.includes(name)) s.invalidate();
    }
  }

  stats() {
    return [...this.snapshots.values()].map((s) => s.stats());
  }
}

/**
 * Concurrency primitives: bounded parallelism, retry with backoff, and a
 * circuit breaker.
 *
 * These exist because unbounded work is the usual cause of a service that
 * "works fine until it suddenly doesn't":
 *
 *   - `Promise.all(items.map(...))` over a large list opens every socket at
 *     once. The old registrar did this behind a semaphore; the retry path did
 *     not, so a burst of failures fanned out unbounded.
 *   - Retrying without jitter synchronises every client into the same retry
 *     wave, turning one upstream hiccup into a self-inflicted thundering herd.
 *   - Retrying a HARD-DOWN dependency just multiplies the damage; a breaker
 *     fails fast instead of queueing work that cannot succeed.
 */
import { createLogger } from "./logger.mjs";

const log = createLogger("concurrency");

/**
 * Counting semaphore.
 *
 * Waiters are FIFO so a saturated pool cannot starve the first caller — LIFO
 * (a plain stack) would let a steady arrival rate keep an early waiter parked
 * indefinitely.
 */
export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    /** @type {Array<() => void>} */
    this.queue = [];
  }

  /** Change the limit at runtime; releases waiters if it grew. */
  setLimit(limit) {
    this.limit = Math.max(1, limit | 0);
    this.#drain();
    return this.limit;
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    // The slot is claimed by #drain BEFORE this resolves — see below.
    await new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    this.active--;
    this.#drain();
  }

  #drain() {
    // Claim the slot here, synchronously, then wake the waiter.
    //
    // Incrementing inside the resumed `acquire()` instead would be a race: the
    // waiter only runs on a later microtask, so this loop would still observe
    // the old `active` and release EVERY queued waiter at once — the limit
    // silently stops applying (measured: limit 3 → 19 concurrent).
    while (this.active < this.limit && this.queue.length) {
      this.active++;
      this.queue.shift()();
    }
  }

  /** Run `fn` holding a slot. Always releases, including on throw. */
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  stats() {
    return { limit: this.limit, active: this.active, queued: this.queue.length };
  }
}

/**
 * Map over items with bounded parallelism.
 *
 * Results keep input order regardless of completion order — callers correlating
 * results with inputs by index is a very easy bug to write otherwise.
 * Rejections are captured per item so one failure cannot abandon in-flight work
 * the way `Promise.all` does.
 *
 * @returns {Promise<Array<{ok: true, value: any} | {ok: false, error: Error}>>}
 */
export async function mapLimit(items, limit, fn, { signal } = {}) {
  const list = [...items];
  const results = new Array(list.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const i = cursor++;
      if (i >= list.length) return;
      try {
        results[i] = { ok: true, value: await fn(list[i], i) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  };

  const n = Math.max(1, Math.min(limit | 0, list.length));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

/** Sleep that rejects promptly on abort instead of running the timer down. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Retry with exponential backoff and full jitter.
 *
 * Jitter is not decoration: with N clients retrying a shared dependency,
 * deterministic backoff realigns them into synchronised waves that keep the
 * dependency down. Full jitter (`random(0, delay)`) spreads them out.
 *
 * @param {() => Promise<T>} fn
 * @param {{retries?: number, baseMs?: number, maxMs?: number,
 *          shouldRetry?: (e: any) => boolean, signal?: AbortSignal,
 *          onRetry?: (info: {attempt: number, delayMs: number, error: any}) => void}} [opts]
 * @template T
 */
export async function retry(fn, {
  retries = 3,
  baseMs = 500,
  maxMs = 30_000,
  shouldRetry = () => true,
  signal,
  onRetry,
} = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error("aborted");
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt === retries || !shouldRetry(err)) throw err;
      // Half jitter, not full. Full jitter (`random(0, ceiling)`) can return a
      // near-zero delay — observed `delayMs=2` against a live 429 — which
      // re-fires instantly, counts as another rejected request, and burns a
      // retry slot without ever letting the limiter drain. Keeping half the
      // window fixed guarantees the delay actually grows, while the random
      // half still de-synchronises concurrent callers so they don't retry in
      // lockstep waves.
      const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
      const delayMs = Math.floor(ceiling / 2 + Math.random() * (ceiling / 2));
      onRetry?.({ attempt: attempt + 1, delayMs, error: err });
      await sleep(delayMs, signal);
    }
  }
  throw lastError;
}

/**
 * Circuit breaker.
 *
 * closed  → calls pass through; consecutive failures are counted
 * open    → calls fail immediately for `resetMs` (stop hammering a dead dep)
 * half    → one trial call decides: success closes, failure re-opens
 *
 * The half-open state is what makes this safe to leave enabled: recovery is
 * detected automatically, without a flood of simultaneous retries at the moment
 * the dependency comes back.
 */
export class CircuitBreaker {
  constructor(name, { threshold = 5, resetMs = 30_000 } = {}) {
    this.name = name;
    this.threshold = threshold;
    this.resetMs = resetMs;
    this.state = "closed";
    this.failures = 0;
    this.openedAt = 0;
    this.trialInFlight = false;
  }

  get isOpen() {
    if (this.state !== "open") return false;
    if (Date.now() - this.openedAt >= this.resetMs) {
      this.state = "half";
      this.trialInFlight = false;
      log.info(`熔断器 ${this.name} 进入半开，允许一次试探`);
      return false;
    }
    return true;
  }

  async run(fn) {
    if (this.isOpen) {
      const waitMs = this.resetMs - (Date.now() - this.openedAt);
      const e = new Error(`熔断器 ${this.name} 已打开，${Math.ceil(waitMs / 1000)}s 后重试`);
      e.code = "CIRCUIT_OPEN";
      throw e;
    }
    // In half-open, admit exactly one probe; the rest fail fast so a recovering
    // dependency isn't hit by the full backlog at once.
    if (this.state === "half") {
      if (this.trialInFlight) {
        const e = new Error(`熔断器 ${this.name} 半开试探中`);
        e.code = "CIRCUIT_OPEN";
        throw e;
      }
      this.trialInFlight = true;
    }
    try {
      const out = await fn();
      this.#onSuccess();
      return out;
    } catch (err) {
      this.#onFailure();
      throw err;
    }
  }

  #onSuccess() {
    if (this.state === "half") log.info(`熔断器 ${this.name} 已恢复，关闭`);
    this.state = "closed";
    this.failures = 0;
    this.trialInFlight = false;
  }

  #onFailure() {
    this.failures++;
    this.trialInFlight = false;
    if (this.state === "half" || this.failures >= this.threshold) {
      if (this.state !== "open") {
        log.warn(`熔断器 ${this.name} 打开`, { failures: this.failures, resetMs: this.resetMs });
      }
      this.state = "open";
      this.openedAt = Date.now();
    }
  }

  stats() {
    return { name: this.name, state: this.state, failures: this.failures };
  }
}

/**
 * Sentinel Proof-of-Work — OPTIONAL, reactive-only.
 *
 * workspace.context.ai *may* answer a signup step with HTTP 423 plus an
 * `X-PoW-Challenge` header, demanding a SHA-256 partial-collision before it
 * will proceed. Measured 2026-08: it does not. A full well-formed signup
 * returns 200 with no challenge header at any step.
 *
 * So this module is a fallback, not part of the happy path:
 *
 *   - Nothing here runs unless a 423 actually arrives.
 *   - The worker pool is created LAZILY on the first challenge, so a service
 *     that never sees one never spawns a thread.
 *   - `POW_ENABLED=false` refuses challenges outright (fail fast instead of
 *     burning CPU) for operators who would rather see the error.
 *
 * Why worker threads at all: difficulty scales exponentially and the solver is
 * a tight synchronous hash loop. Measured single-threaded: 12 bits ≈ 24 ms,
 * 16 ≈ 105 ms, 20 ≈ 3.4 s. Solving 20 bits on the main thread would stall the
 * event loop for seconds — blocking the relay's request handling, not just
 * registration. Off-thread keeps a rare, expensive fallback from taking the
 * whole service down with it.
 */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import os from "node:os";

const WORKER_PATH = fileURLToPath(new URL("./pow-worker.mjs", import.meta.url));

/** Give up rather than grind forever on an absurd difficulty. */
const DEFAULT_MAX_ATTEMPTS = 10_000_000;

/**
 * Cap concurrent solvers. PoW is pure CPU: letting N registrations each grab a
 * core starves the event loop and makes every in-flight HTTP request time out —
 * the failure mode looks like a network problem, not a CPU one.
 */
const MAX_WORKERS = Math.max(1, Math.min(4, os.availableParallelism?.() ?? os.cpus().length) - 1);

/**
 * PoW-specific headers.
 *
 * Deliberately EMPTY of identity headers. This used to mint its own
 * `x-visitor-id` / `x-request-id`, which collided with the real device
 * fingerprint set in contextai.mjs: HTTP allows repeated headers, so undici
 * merged both into `x-visitor-id: 51270871…, 72c9c4d0…`. A comma-joined pair
 * of fingerprints is something no browser ever sends — far more conspicuous
 * than either value alone.
 *
 * The device fingerprint is now the single source of those headers (see
 * device.mjs / baseHeaders). `x-request-id` is dropped entirely: a real browser
 * only sends it after a successful sentinel identify, which measurement shows
 * this deployment never performs.
 */
export function makeHeaders() {
  return {};
}

/**
 * Parse the `X-PoW-Challenge` header (base64-encoded JSON).
 * @returns {{nonce: string, difficulty: number} | null}
 */
export function parseChallenge(headerValue) {
  if (!headerValue) return null;
  try {
    const json = Buffer.from(headerValue, "base64").toString("utf8");
    const o = JSON.parse(json);
    if (typeof o?.nonce !== "string" || !Number.isFinite(o?.difficulty)) return null;
    return { nonce: o.nonce, difficulty: o.difficulty };
  } catch {
    return null;
  }
}

/** Encode a solution for the `X-PoW-Solution` header. */
export function encodeSolution(sol) {
  return Buffer.from(JSON.stringify(sol), "utf8").toString("base64");
}

class PowPool {
  constructor() {
    /** @type {Worker[]} */
    this.idle = [];
    this.size = 0;
    /** @type {Array<(w: Worker) => void>} */
    this.waiting = [];
  }

  async acquire() {
    const w = this.idle.pop();
    if (w) return w;
    if (this.size < MAX_WORKERS) {
      this.size++;
      // unref: a parked solver must never hold the process open at shutdown.
      const worker = new Worker(WORKER_PATH);
      worker.unref();
      return worker;
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  release(w) {
    const next = this.waiting.shift();
    if (next) next(w);
    else this.idle.push(w);
  }

  /** Drop a worker that errored; it may be in an undefined state. */
  discard(w) {
    this.size--;
    w.terminate().catch(() => {});
    const next = this.waiting.shift();
    if (next) {
      this.size++;
      const worker = new Worker(WORKER_PATH);
      worker.unref();
      next(worker);
    }
  }

  async shutdown() {
    const all = this.idle.splice(0);
    this.size -= all.length;
    await Promise.allSettled(all.map((w) => w.terminate()));
  }
}

/** Created on first use — a service that never sees a 423 never spawns a thread. */
let pool = null;

/**
 * Solve a challenge off the main thread.
 *
 * @param {{nonce: string, difficulty: number}} challenge
 * @param {{maxAttempts?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<{nonce: string, counter: number}>}
 */
export async function solve(challenge, { maxAttempts = DEFAULT_MAX_ATTEMPTS, signal } = {}) {
  if (!challenge?.nonce) throw new Error("PoW: 无效挑战");
  pool ??= new PowPool();
  const worker = await pool.acquire();

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onMessage = (msg) => {
      cleanup();
      pool.release(worker);
      if (msg.ok) resolve({ nonce: challenge.nonce, counter: msg.counter });
      else reject(new Error(msg.error || `PoW 求解失败 (difficulty=${challenge.difficulty})`));
    };
    const onError = (err) => {
      cleanup();
      pool.discard(worker);
      reject(err);
    };
    // A worker mid-solve can't be interrupted cooperatively, so abort kills it.
    const onAbort = () => {
      cleanup();
      pool.discard(worker);
      reject(new Error("PoW 已取消"));
    };

    worker.on("message", onMessage);
    worker.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.postMessage({ nonce: challenge.nonce, difficulty: challenge.difficulty, maxAttempts });
  });
}

/** Terminate pooled workers (tests / graceful shutdown). */
export async function shutdown() {
  await pool?.shutdown();
  pool = null;
}

/** True once a solver thread has actually been spawned. */
export function isActive() {
  return pool !== null && pool.size > 0;
}

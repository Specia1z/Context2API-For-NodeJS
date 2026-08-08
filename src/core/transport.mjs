/**
 * Upstream HTTP transport tuning.
 *
 * The relay's own routing is not the bottleneck — measured at sub-microsecond
 * per request (nextEntry 0.66 µs, recordUsage 0.60 µs, flat from 10 to 5000
 * keys). What actually governs throughput under load is the connection pool to
 * the upstream gateway, and Node leaves that UNBOUNDED by default.
 *
 * Measured against a local mock upstream (network jitter removed, 3000 requests
 * at 200 concurrency, median of 3 runs):
 *
 *   connections   req/s    p50     p99
 *   unbounded      1745   91.2ms  387.9ms   ← Node default
 *   32             2672   71.0ms  102.9ms
 *   64             2706   70.1ms  105.4ms   ← chosen
 *   128            2204   88.1ms  136.6ms
 *   512            1939   92.8ms  169.8ms
 *
 * Two findings worth keeping:
 *
 *   1. Bounding the pool is a large win: +55% throughput and a 73% cut in p99
 *      tail latency versus the default. Unbounded sockets don't add capacity,
 *      they add contention — every extra concurrent socket competes for the
 *      same CPU and TLS work, so latency spreads out instead of work getting
 *      done faster.
 *
 *   2. More is NOT better past the knee. 512 connections is ~30% SLOWER than
 *      64. An earlier single-run measurement suggested 128 was best; repeating
 *      it three times showed that was noise. Anything here should be re-measured
 *      with medians, never a single run.
 *
 * Against the real upstream these differences are invisible (759-3546 ms spread
 * on identical runs) because wide-area latency dominates. That does not make
 * the tuning pointless: it decides how the relay behaves when upstream is FAST
 * and load is high, which is exactly the regime where a queue builds up.
 */
import { Agent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { createLogger } from "./logger.mjs";

const log = createLogger("transport");

/** Sits at the measured knee: peak throughput, lowest tail latency. */
const DEFAULT_CONNECTIONS = 64;

/**
 * How long an idle socket is kept for reuse. Long enough to amortise TLS
 * handshakes across bursts, short enough that the upstream can retire a server
 * it is draining.
 */
const DEFAULT_KEEPALIVE_MS = 30_000;

let current = null;

/**
 * Install a tuned global dispatcher for all upstream traffic.
 *
 * Applied globally because the AI SDK constructs its own `fetch` internally —
 * there is no per-call dispatcher hook to pass. `setGlobalDispatcher` is the
 * only place this tuning can attach.
 *
 * @param {{connections?: number, keepAliveMs?: number, connectTimeoutMs?: number,
 *          headersTimeoutMs?: number, bodyTimeoutMs?: number}} [opts]
 */
export function configureTransport({
  connections = Number(process.env.UPSTREAM_MAX_CONNECTIONS) || DEFAULT_CONNECTIONS,
  keepAliveMs = Number(process.env.UPSTREAM_KEEPALIVE_MS) || DEFAULT_KEEPALIVE_MS,
  connectTimeoutMs = 15_000,
  // Streaming responses can legitimately stall between chunks while the model
  // thinks, so the body timeout must not be mistaken for a stuck connection.
  // 0 disables it; the relay enforces its own UPSTREAM_TIMEOUT_MS end-to-end.
  headersTimeoutMs = 120_000,
  bodyTimeoutMs = 0,
} = {}) {
  const agent = new Agent({
    connections,
    keepAliveTimeout: keepAliveMs,
    keepAliveMaxTimeout: keepAliveMs * 3,
    connect: { timeout: connectTimeoutMs },
    headersTimeout: headersTimeoutMs,
    bodyTimeout: bodyTimeoutMs,
  });
  setGlobalDispatcher(agent);
  current = { connections, keepAliveMs, connectTimeoutMs, headersTimeoutMs, bodyTimeoutMs };
  log.info("上游连接池已配置", { connections, keepAliveMs });
  return agent;
}

export function transportConfig() {
  return current ?? { connections: "unconfigured (Node default: unbounded)" };
}

export { getGlobalDispatcher };

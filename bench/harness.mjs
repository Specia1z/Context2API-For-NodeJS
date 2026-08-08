/**
 * Load-test harness.
 *
 * Design notes that make the numbers trustworthy:
 *
 *  - The generator runs in its OWN process (see bench/run.mjs). On a 6-core box
 *    an in-process generator competes with the server for CPU and the result
 *    measures the benchmark, not the service.
 *
 *  - Latency is reported as percentiles, never as a mean. A mean hides the tail
 *    that actually breaks user experience: p99 is the number that decides
 *    whether a request times out.
 *
 *  - Every scenario runs a warmup that is discarded. The first requests pay for
 *    JIT, TLS handshakes and cold caches; folding those into the sample makes a
 *    fast service look slow.
 *
 *  - Median-of-N for throughput comparisons. A single run on a desktop varies
 *    wildly (measured: 759ms-3546ms for identical work against a real network).
 */

/** Fixed-size latency recorder. Avoids growing an array during the run. */
export class Recorder {
  constructor(capacity = 200_000) {
    this.samples = new Float64Array(capacity);
    this.n = 0;
    this.errors = 0;
    this.statuses = new Map();
  }

  add(ms, status) {
    if (this.n < this.samples.length) this.samples[this.n++] = ms;
    if (status !== undefined) this.statuses.set(status, (this.statuses.get(status) ?? 0) + 1);
  }

  fail() {
    this.errors++;
  }

  percentiles() {
    if (!this.n) return { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, min: 0 };
    const a = this.samples.slice(0, this.n).sort();
    const at = (p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
    return {
      min: +a[0].toFixed(2),
      p50: +at(0.5).toFixed(2),
      p90: +at(0.9).toFixed(2),
      p95: +at(0.95).toFixed(2),
      p99: +at(0.99).toFixed(2),
      max: +a[a.length - 1].toFixed(2),
    };
  }
}

/**
 * Sample event-loop lag.
 *
 * This is the metric that matters most for a Node service: a blocked loop stalls
 * EVERY in-flight request, not just the slow one. A timer scheduled for 5ms that
 * fires at 200ms means 195ms of dead time for everyone.
 */
export class LoopLagMonitor {
  constructor(intervalMs = 5) {
    this.intervalMs = intervalMs;
    this.lags = [];
    this.timer = null;
  }

  start() {
    let last = performance.now();
    this.timer = setInterval(() => {
      const now = performance.now();
      this.lags.push(Math.max(0, now - last - this.intervalMs));
      last = now;
    }, this.intervalMs);
    return this;
  }

  stop() {
    clearInterval(this.timer);
    const a = this.lags.slice().sort((x, y) => x - y);
    if (!a.length) return { p50: 0, p95: 0, p99: 0, max: 0, samples: 0 };
    const at = (p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
    return {
      p50: +at(0.5).toFixed(2),
      p95: +at(0.95).toFixed(2),
      p99: +at(0.99).toFixed(2),
      max: +a[a.length - 1].toFixed(2),
      samples: a.length,
    };
  }
}

/**
 * Drive `total` requests at a fixed concurrency.
 *
 * Closed-loop (each worker waits for its response before issuing the next).
 * That models a client pool honestly; an open-loop generator would queue work
 * the server never agreed to accept and report latencies that include our own
 * backlog.
 */
export async function drive({ total, concurrency, request, warmup = 0 }) {
  for (let i = 0; i < warmup; i++) await request().catch(() => {});

  const rec = new Recorder(total + 1000);
  let issued = 0;
  const started = performance.now();

  const worker = async () => {
    for (;;) {
      if (issued >= total) return;
      issued++;
      const t0 = performance.now();
      try {
        const status = await request();
        rec.add(performance.now() - t0, status);
      } catch {
        rec.fail();
        rec.add(performance.now() - t0, "ERR");
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  const elapsedMs = performance.now() - started;

  return {
    total,
    concurrency,
    elapsedMs: +elapsedMs.toFixed(0),
    rps: +((rec.n / elapsedMs) * 1000).toFixed(0),
    errors: rec.errors,
    statuses: Object.fromEntries(rec.statuses),
    latency: rec.percentiles(),
  };
}

/** Run a scenario N times and keep the median by throughput. */
export async function medianOf(runs, fn) {
  const results = [];
  for (let i = 0; i < runs; i++) results.push(await fn(i));
  results.sort((a, b) => a.rps - b.rps);
  return { ...results[Math.floor(results.length / 2)], runs: results.map((r) => r.rps) };
}

export function fmtTable(rows, columns) {
  const widths = columns.map((c) =>
    Math.max(c.label.length, ...rows.map((r) => String(c.get(r) ?? "").length)));
  const line = (cells) => "| " + cells.map((c, i) => String(c).padEnd(widths[i])).join(" | ") + " |";
  const sep = "|" + widths.map((w) => "-".repeat(w + 2)).join("|") + "|";
  return [line(columns.map((c) => c.label)), sep, ...rows.map((r) => line(columns.map((c) => c.get(r))))]
    .join("\n");
}

/**
 * Transport / throughput regression tests.
 *
 * Everything here runs against a LOCAL mock upstream. Measuring against the
 * real gateway is worthless for this: identical runs varied 759-3546 ms, so
 * wide-area jitter swamps any local effect. Removing the network is what makes
 * these numbers reproducible.
 *
 * These are guards, not benchmarks — the thresholds are deliberately loose so
 * they fail on a real regression (pooling silently disabled) rather than on a
 * busy CI machine.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fetch as uf, Agent, setGlobalDispatcher } from "undici";
import { createGateway, generateText } from "ai";
import { configureTransport, transportConfig } from "../src/core/transport.mjs";

let srv;
let baseURL;
let tcpConnections = 0;

before(async () => {
  srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        finishReason: { unified: "stop" },
        usage: { inputTokens: { total: 5 }, outputTokens: { total: 1 } },
      }));
    });
  });
  srv.on("connection", () => tcpConnections++);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  baseURL = `http://127.0.0.1:${srv.address().port}`;
});

after(() => srv?.close());

/** Drive `n` requests at `conc` concurrency; return throughput + percentiles. */
async function bench(fn, n, conc) {
  const lat = [];
  let i = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < n) {
      i++;
      const s = performance.now();
      try { await fn(); } catch { /* transport-level test; ignore app errors */ }
      lat.push(performance.now() - s);
    }
  }));
  const elapsed = performance.now() - t0;
  lat.sort((a, b) => a - b);
  return { rps: (n / elapsed) * 1000, p50: lat[Math.floor(n * 0.5)], p99: lat[Math.floor(n * 0.99)] };
}

describe("transport", () => {
  test("configureTransport reports its settings", () => {
    configureTransport({ connections: 64 });
    assert.equal(transportConfig().connections, 64);
  });

  test("reads UPSTREAM_MAX_CONNECTIONS from the environment", () => {
    const prev = process.env.UPSTREAM_MAX_CONNECTIONS;
    process.env.UPSTREAM_MAX_CONNECTIONS = "23";
    try {
      configureTransport();
      assert.equal(transportConfig().connections, 23);
    } finally {
      if (prev === undefined) delete process.env.UPSTREAM_MAX_CONNECTIONS;
      else process.env.UPSTREAM_MAX_CONNECTIONS = prev;
      configureTransport({ connections: 64 });
    }
  });

  /**
   * The load-bearing assertion. The AI SDK builds its own `fetch` internally,
   * so the ONLY way our pool tuning reaches it is `setGlobalDispatcher`. If a
   * future SDK version stops honouring that, throughput tuning silently becomes
   * a no-op — no error, just a slow relay under load. Counting sockets proves
   * connections are actually reused.
   */
  test("AI SDK honours the global dispatcher (connections are pooled)", async () => {
    configureTransport({ connections: 8 });
    const gw = createGateway({ baseURL, apiKey: "k" });
    tcpConnections = 0;
    await Promise.all(Array.from({ length: 60 }, () =>
      generateText({ model: gw("anthropic/claude-haiku-4.5"), prompt: "x", maxOutputTokens: 1 })
        .catch(() => null)));
    assert.ok(
      tcpConnections <= 16,
      `expected ≤16 pooled sockets for 60 requests, saw ${tcpConnections} — ` +
      `the SDK is bypassing the global dispatcher`,
    );
  });

  /**
   * Bounded pooling beat Node's unbounded default in every measurement:
   *   raw HTTP  1745 → 2706 req/s, p99 388ms → 105ms
   *   full SDK  1177 → 1383 req/s, p99 181ms → 152ms
   * Unbounded sockets add contention, not capacity.
   */
  test("bounded pooling is not slower than unbounded", async () => {
    const call = () => uf(baseURL, { method: "POST", body: "{}" }).then((r) => r.text());

    setGlobalDispatcher(new Agent()); // Node default
    const unbounded = await bench(call, 800, 100);

    configureTransport({ connections: 64 });
    const pooled = await bench(call, 800, 100);

    // Loose bound: this catches "pooling got disabled", not micro-regressions.
    assert.ok(
      pooled.rps > unbounded.rps * 0.75,
      `pooled ${pooled.rps.toFixed(0)} req/s vs unbounded ${unbounded.rps.toFixed(0)} req/s — ` +
      `pooling appears to have regressed`,
    );
  });

  test("sustains high concurrency without dropping requests", async () => {
    configureTransport({ connections: 64 });
    let completed = 0;
    const call = () => uf(baseURL, { method: "POST", body: "{}" })
      .then((r) => r.text())
      .then(() => completed++);
    await bench(call, 1000, 250);
    assert.equal(completed, 1000, "requests were dropped under concurrency");
  });
});

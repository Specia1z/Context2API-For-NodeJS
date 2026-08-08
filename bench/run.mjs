/**
 * Load-test scenarios.
 *
 * Run:  node bench/run.mjs
 *
 * Upstream is a LOCAL mock. Measuring against the real gateway is useless for
 * this purpose: identical runs varied 759-3546 ms because wide-area latency
 * dominates, which would drown out every property we actually control. The
 * mock isolates our routing, caching, serialization and event-loop behaviour.
 *
 * The generator shares this machine with the server (6 cores), so absolute
 * throughput is a floor, not a ceiling. Relative comparisons and event-loop lag
 * are the trustworthy signals here.
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import { fetch as uf, Agent } from "undici";
import os from "node:os";
import { drive, medianOf, LoopLagMonitor, fmtTable } from "./harness.mjs";
import { Store, Status } from "../src/pool/store.mjs";
import { PoolView } from "../src/pool/view.mjs";

const BENCH_DB = "data/bench-pool.db";
const RELAY_PORT = 8099;
const MOCK_PORT = 8098;

const cleanDb = () =>
  ["", "-wal", "-shm"].forEach((s) => rmSync(BENCH_DB + s, { force: true }));

/** Mock upstream: instant, deterministic, no network. */
function startMockUpstream() {
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        finishReason: { unified: "stop" },
        usage: { inputTokens: { total: 12 }, outputTokens: { total: 4 } },
      }));
    });
  });
  return new Promise((r) => srv.listen(MOCK_PORT, "127.0.0.1", () => r(srv)));
}

function seedPool(count) {
  cleanDb();
  mkdirSync("data", { recursive: true });
  const store = new Store(BENCH_DB);
  store.db.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    store.db.prepare(
      "INSERT INTO accounts (email,password,ctx_key,org_id,credits,status) VALUES (?,?,?,?,?,?)",
    ).run(`bench${i}@x.com`, "p", `ctx_bench${String(i).padStart(6, "0")}_${"k".repeat(20)}`,
      "org", 600, Status.ACTIVE);
  }
  store.db.exec("COMMIT");
  store.close();
}

async function waitFor(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await uf(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) { await r.text(); return true; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function startRelay(env) {
  const child = spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  return child;
}

const results = { meta: {}, scenarios: [] };

async function main() {
  console.log("=".repeat(64));
  console.log("  Context2API 压测");
  console.log("=".repeat(64));

  results.meta = {
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0].model,
    memGB: +(os.totalmem() / 1e9).toFixed(1),
    freeGB: +(os.freemem() / 1e9).toFixed(1),
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    date: new Date().toISOString(),
  };
  console.log(`  ${results.meta.cpuModel} · ${results.meta.cpus} 核 · Node ${results.meta.node}`);
  console.log(`  内存 ${results.meta.memGB}GB（空闲 ${results.meta.freeGB}GB）`);
  console.log("");

  // ---------------------------------------------------------------
  // A. In-process: snapshot reads vs direct SQLite, at pool scale.
  //    This is the change that mattered most, so it is measured first
  //    and without any HTTP in the path.
  // ---------------------------------------------------------------
  console.log("── A. 存储读取：快照 vs 直读 SQLite ──\n");
  for (const size of [100, 1000, 10_000]) {
    seedPool(size);
    const store = new Store(BENCH_DB);
    const view = new PoolView(store, { minCredits: 5, ttlMs: 5000 });
    view.warm();

    const ITER = 2000;
    // Direct: every call is a synchronous full scan.
    const lagDirect = new LoopLagMonitor(5).start();
    let t0 = performance.now();
    for (let i = 0; i < ITER; i++) store.activeKeyCredits(5);
    const directMs = (performance.now() - t0) / ITER;
    const dLag = lagDirect.stop();

    // Snapshot: one scan per TTL, the rest are Map lookups.
    const lagSnap = new LoopLagMonitor(5).start();
    t0 = performance.now();
    for (let i = 0; i < ITER; i++) view.keyCredits();
    const snapMs = (performance.now() - t0) / ITER;
    const sLag = lagSnap.stop();

    store.close();
    const row = {
      size,
      directUs: +(directMs * 1000).toFixed(1),
      snapUs: +(snapMs * 1000).toFixed(2),
      speedup: +(directMs / snapMs).toFixed(0),
      directLagP99: dLag.p99,
      snapLagP99: sLag.p99,
    };
    results.scenarios.push({ group: "storage", ...row });
    console.log(`  ${String(size).padStart(6)} 账号  直读 ${String(row.directUs).padStart(8)}µs  ` +
      `快照 ${String(row.snapUs).padStart(7)}µs  提速 ${row.speedup}x  ` +
      `事件循环 p99: ${row.directLagP99}ms → ${row.snapLagP99}ms`);
  }

  // ---------------------------------------------------------------
  // B. HTTP: the relay's hot read path under concurrency.
  // ---------------------------------------------------------------
  console.log("\n── B. HTTP 端点吞吐（10k 账号号池）──\n");
  seedPool(10_000);
  const mock = await startMockUpstream();
  const relay = startRelay({
    POOL_MODE: "embedded",
    DB_PATH: BENCH_DB,
    PORT: String(RELAY_PORT),
    CONTEXT_API_KEY: "",
    CONTEXT_GATEWAY_URL: `http://127.0.0.1:${MOCK_PORT}`,
    LOG_LEVEL: "silent",
    ENABLE_UPSTREAM_SENTINEL: "false",
    REFRESH_INTERVAL_MIN: "0",
    REVIVE_INTERVAL_MIN: "0",
    PROXY_CHECK_INTERVAL_MIN: "0",
    ADMIN_PASSWORD: "",
    API_TOKEN: "",
  });

  const base = `http://127.0.0.1:${RELAY_PORT}`;
  if (!await waitFor(`${base}/health`, 40_000)) {
    relay.kill(); mock.close();
    throw new Error("relay 启动超时");
  }
  // Bounded pool so the generator itself doesn't become the bottleneck.
  const dispatcher = new Agent({ connections: 128 });

  const endpoints = [
    { name: "GET /health", path: "/health" },
    { name: "GET /api/keys", path: "/api/keys" },
    { name: "GET /api/keys?detail", path: "/api/keys?format=detail" },
    { name: "GET /api/stats", path: "/api/stats" },
  ];

  for (const ep of endpoints) {
    for (const concurrency of [1, 50, 200]) {
      const total = concurrency === 1 ? 300 : 3000;
      const r = await medianOf(3, () => drive({
        total, concurrency, warmup: 50,
        request: async () => {
          const res = await uf(base + ep.path, { dispatcher });
          await res.text();
          return res.status;
        },
      }));
      const row = { group: "http", endpoint: ep.name, concurrency, ...r };
      results.scenarios.push(row);
      console.log(`  ${ep.name.padEnd(24)} c=${String(concurrency).padStart(3)}  ` +
        `${String(r.rps).padStart(6)} rps  p50=${String(r.latency.p50).padStart(6)}ms  ` +
        `p99=${String(r.latency.p99).padStart(7)}ms  err=${r.errors}`);
    }
  }

  // ---------------------------------------------------------------
  // C. Full inference path through the relay (mock upstream).
  //    Exercises routing, protocol translation, usage accounting.
  // ---------------------------------------------------------------
  console.log("\n── C. 完整推理链路（OpenAI 协议 → mock 上游）──\n");
  const body = JSON.stringify({
    model: "anthropic/claude-haiku-4.5",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 16,
  });
  for (const concurrency of [1, 25, 100, 250]) {
    const total = concurrency === 1 ? 200 : 2000;
    const r = await medianOf(3, () => drive({
      total, concurrency, warmup: 30,
      request: async () => {
        const res = await uf(`${base}/v1/chat/completions`, {
          method: "POST", dispatcher,
          headers: { "Content-Type": "application/json" },
          body,
        });
        await res.text();
        return res.status;
      },
    }));
    const row = { group: "inference", concurrency, ...r };
    results.scenarios.push(row);
    console.log(`  并发 ${String(concurrency).padStart(3)}  ${String(r.rps).padStart(6)} rps  ` +
      `p50=${String(r.latency.p50).padStart(6)}ms  p95=${String(r.latency.p95).padStart(7)}ms  ` +
      `p99=${String(r.latency.p99).padStart(7)}ms  err=${r.errors}  状态=${JSON.stringify(r.statuses)}`);
  }

  // ---------------------------------------------------------------
  // D. Sustained soak: does anything degrade over time?
  //    Catches leaks and cache pathologies a short burst hides.
  // ---------------------------------------------------------------
  console.log("\n── D. 持续负载（60 秒，并发 100）──\n");
  const soakStart = Date.now();
  const buckets = [];
  const memBefore = await (await uf(`${base}/health`)).json().then(() => process.memoryUsage().rss);
  for (let bucket = 0; bucket < 6; bucket++) {
    const r = await drive({
      total: 1500, concurrency: 100,
      request: async () => {
        const res = await uf(`${base}/v1/chat/completions`, {
          method: "POST", dispatcher,
          headers: { "Content-Type": "application/json" },
          body,
        });
        await res.text();
        return res.status;
      },
    });
    buckets.push({ bucket: bucket + 1, rps: r.rps, p99: r.latency.p99, errors: r.errors });
    console.log(`  第 ${bucket + 1}/6 段  ${String(r.rps).padStart(6)} rps  ` +
      `p99=${String(r.latency.p99).padStart(7)}ms  err=${r.errors}`);
  }
  const first = buckets[0].rps;
  const last = buckets.at(-1).rps;
  const drift = +(((last - first) / first) * 100).toFixed(1);
  results.scenarios.push({ group: "soak", buckets, driftPct: drift,
    durationSec: Math.round((Date.now() - soakStart) / 1000) });
  console.log(`  吞吐漂移: ${drift > 0 ? "+" : ""}${drift}%（负值表示衰减）`);

  // ---------------------------------------------------------------
  // E. Snapshot cache behaviour under write pressure.
  //    A write invalidates the cache; this shows the real hit rate.
  // ---------------------------------------------------------------
  console.log("\n── E. 缓存命中率 ──\n");
  const cacheStats = await (await uf(`${base}/api/cache`)).json();
  for (const s of cacheStats.snapshots) {
    console.log(`  ${s.name.padEnd(12)} 命中率 ${String(s.hitRate).padStart(5)}%  ` +
      `(${s.hits} 命中 / ${s.misses} 重载)`);
  }
  results.scenarios.push({ group: "cache", snapshots: cacheStats.snapshots });

  const finalStats = await (await uf(`${base}/api/stats`)).json();
  results.meta.poolSize = finalStats.total;
  results.meta.rssAfterMB = +(process.memoryUsage().rss / 1e6).toFixed(0);

  relay.kill();
  mock.close();
  await new Promise((r) => setTimeout(r, 500));
  cleanDb();

  writeFileSync("bench/results.json", JSON.stringify(results, null, 2));
  console.log("\n" + "=".repeat(64));
  console.log("  结果已写入 bench/results.json");
  console.log("=".repeat(64));
}

main().catch((e) => {
  console.error("压测失败:", e);
  cleanDb();
  process.exit(1);
});

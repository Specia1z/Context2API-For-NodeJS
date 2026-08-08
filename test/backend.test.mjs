/**
 * Key-backend + single-process integration tests.
 *
 * Covers the three topologies the relay supports (static / remote / embedded)
 * and the two bugs found while wiring them:
 *   - the 404 catch-all shadowing the pool router
 *   - embedded mode never re-syncing after the initial load
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { RemoteBackend, EmbeddedBackend, createBackend } from "../src/pool/backend.mjs";
import { PoolService } from "../src/pool/service.mjs";
import { config as baseConfig } from "../src/core/config.mjs";
import { Status, maskKey } from "../src/pool/store.mjs";

/** A stand-in pool service exposing just the endpoints RemoteBackend uses. */
let poolSrv, poolUrl;
let poolState = { keys: [], reports: [], usage: [], detailSupported: true };

before(async () => {
  poolSrv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url.startsWith("/api/keys?format=detail")) {
        if (!poolState.detailSupported) return j(404, { error: "not found" });
        return j(200, { keys: poolState.keys, count: poolState.keys.length });
      }
      if (req.url.startsWith("/api/keys?format=plain")) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end(poolState.keys.map((k) => k.key).join("\n"));
      }
      if (req.url === "/api/keys/report") {
        poolState.reports.push(JSON.parse(body));
        return j(200, { updated: true });
      }
      if (req.url === "/api/usage/ingest") {
        poolState.usage.push(JSON.parse(body));
        return j(200, { ok: true });
      }
      j(404, {});
    });
  });
  await new Promise((r) => poolSrv.listen(0, "127.0.0.1", r));
  poolUrl = `http://127.0.0.1:${poolSrv.address().port}`;
});

after(() => poolSrv?.close());

function seedActive(store, n, credits = 600) {
  for (let i = 0; i < n; i++) {
    const a = store.createAccount({ email: `e${i}-${Math.random()}@x`, password: "p" });
    Object.assign(a, {
      ctx_key: `ctx_seed${i}_${"z".repeat(20)}`, org_id: "o", credits, status: Status.ACTIVE,
    });
    store.updateAccount(a);
  }
}

function embeddedService() {
  const cfg = structuredClone(baseConfig);
  cfg.pool.dbPath = ":memory:";
  cfg.pool.creditRefreshMin = 0;
  cfg.pool.reviveMin = 0;
  cfg.proxy.checkIntervalMin = 0;
  cfg.admin.apiToken = "";
  cfg.admin.password = "";
  cfg.admin.passwordHash = "";
  return new PoolService(cfg).start();
}

describe("backend selection", () => {
  test("embedded wins when a service is supplied", () => {
    const svc = embeddedService();
    const b = createBackend({ config: svc.config, poolService: svc });
    assert.ok(b instanceof EmbeddedBackend);
    assert.match(b.describe(), /^embedded/);
    return svc.stop();
  });

  test("remote is used when only a URL is configured", () => {
    const cfg = structuredClone(baseConfig);
    cfg.pool.url = poolUrl;
    const b = createBackend({ config: cfg });
    assert.ok(b instanceof RemoteBackend);
  });

  test("null when neither is configured (static keys only)", () => {
    const cfg = structuredClone(baseConfig);
    cfg.pool.url = "";
    assert.equal(createBackend({ config: cfg }), null);
  });
});

describe("RemoteBackend", () => {
  test("prefers format=detail so credit-aware routing works", async () => {
    poolState = { keys: [{ key: "ctx_a", credits: 500 }], reports: [], usage: [], detailSupported: true };
    const rows = await new RemoteBackend({ url: poolUrl }).fetchKeys();
    assert.deepEqual(rows, [{ key: "ctx_a", credits: 500 }]);
  });

  /** An older pool has no format=detail; routing degrades rather than failing. */
  test("falls back to format=plain", async () => {
    poolState = { keys: [{ key: "ctx_a" }, { key: "ctx_b" }], reports: [], usage: [], detailSupported: false };
    const rows = await new RemoteBackend({ url: poolUrl }).fetchKeys();
    assert.deepEqual(rows.map((r) => r.key), ["ctx_a", "ctx_b"]);
    assert.equal(rows[0].credits, undefined, "plain format carries no credit data");
  });

  test("reportBadKey never throws into the request path", async () => {
    poolState.reports = [];
    const b = new RemoteBackend({ url: poolUrl });
    assert.doesNotThrow(() => b.reportBadKey("ctx_a", "402"));
    // Fire-and-forget: a failing pool must not fail the user's request.
    assert.doesNotThrow(() => new RemoteBackend({ url: "http://127.0.0.1:1" }).reportBadKey("k", "r"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(poolState.reports[0]?.key, "ctx_a");
  });

  test("pushUsage surfaces failures to the caller", async () => {
    await assert.rejects(() => new RemoteBackend({ url: "http://127.0.0.1:1" }).pushUsage({}));
  });
});

describe("EmbeddedBackend", () => {
  test("reads keys synchronously from the warm snapshot", async () => {
    const svc = embeddedService();
    try {
      seedActive(svc.store, 3);
      const rows = new EmbeddedBackend(svc).fetchKeys();
      assert.equal(rows.length, 3);
      assert.equal(rows[0].credits, 600);
    } finally { await svc.stop(); }
  });

  test("ingests usage and links it by account id", async () => {
    const svc = embeddedService();
    try {
      seedActive(svc.store, 1);
      const key = svc.store.listAccounts(Status.ACTIVE)[0].ctx_key;
      const out = new EmbeddedBackend(svc).pushUsage({
        per_key: { [maskKey(key)]: { requests: 3, costUsd: 1 } },
        total: { requests: 3 },
      });
      assert.equal(out.keys, 1);
      // Embedded resolves the join against live data, so the relay's mask
      // function and the pool's cannot drift apart in between.
      assert.equal(svc.store.listKeyUsage()[0].account_id, 1);
    } finally { await svc.stop(); }
  });

  test("reportBadKey is non-blocking and swallows errors", async () => {
    const svc = embeddedService();
    try {
      const b = new EmbeddedBackend(svc);
      assert.doesNotThrow(() => b.reportBadKey("ctx_nonexistent", "402"));
      await new Promise((r) => setTimeout(r, 50));
    } finally { await svc.stop(); }
  });
});

describe("single-process wiring", () => {
  /**
   * Regression: the relay's 404 catch-all was registered before the pool
   * router, so every /api/* request returned "Unknown endpoint" even though the
   * router was mounted. Express matches middleware in registration order.
   */
  test("the pool router is reachable when a catch-all exists", async () => {
    const svc = embeddedService();
    const app = express();
    app.use(express.json());
    app.use("/api", svc.router());
    app.use((req, res) => res.status(404).json({ error: "not_found" }));
    const srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      assert.equal((await fetch(`${base}/api/health`)).status, 200);
      assert.equal((await fetch(`${base}/nope`)).status, 404);
    } finally {
      srv.close();
      await svc.stop();
    }
  });

  /**
   * Regression: embedded mode synced keys once at boot and never again — worse
   * than remote mode, which at least polls. Now the store's mutation broadcast
   * drives the re-sync.
   */
  test("account changes notify subscribers immediately", async () => {
    const svc = embeddedService();
    try {
      let notifications = 0;
      svc.store.onMutate(() => notifications++);
      seedActive(svc.store, 2);
      assert.ok(notifications > 0, "store must broadcast its own mutations");

      const backend = new EmbeddedBackend(svc);
      assert.equal(backend.fetchKeys().length, 2);

      const id = svc.store.listAccounts(Status.ACTIVE)[0].id;
      svc.store.deleteAccount(id);
      // No polling interval to wait out — the snapshot is already invalidated.
      assert.equal(backend.fetchKeys().length, 1);
    } finally { await svc.stop(); }
  });

  test("a batch of mutations can be coalesced by the subscriber", async () => {
    const svc = embeddedService();
    try {
      let resyncs = 0;
      let queued = false;
      svc.store.onMutate(() => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; resyncs++; });
      });
      // One registration fires several mutations (create + update); rebuilding
      // the gateway map for each would be pure waste.
      seedActive(svc.store, 20);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(resyncs < 20, `expected coalescing, got ${resyncs} resyncs for 40 mutations`);
      assert.ok(resyncs >= 1, "at least one resync must happen");
    } finally { await svc.stop(); }
  });
});

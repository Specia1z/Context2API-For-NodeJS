/**
 * Pool API + service-wiring tests.
 *
 * Runs the real Express router over a real (in-memory) store against a mock
 * upstream — no network, no credits. These cover the contract the relay depends
 * on, plus the auth boundary and the cache-coherency bug found during wiring.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { PoolService } from "../src/pool/service.mjs";
import { config as baseConfig } from "../src/core/config.mjs";
import { Store, Status, maskKey } from "../src/pool/store.mjs";
import { PoolView } from "../src/pool/view.mjs";
import { hashPassword, verifyPassword } from "../src/pool/api.mjs";

let upstream, upstreamUrl, upstreamN = 0;

before(async () => {
  upstream = createServer((req, res) => {
    const j = (code, obj, hdr = {}) => {
      res.writeHead(code, { "Content-Type": "application/json", ...hdr });
      res.end(JSON.stringify(obj));
    };
    if (req.url.includes("sign-up")) return j(200, { user: { id: `u${++upstreamN}` } });
    if (req.url.includes("sign-in")) return j(200, { token: "t" }, { "Set-Cookie": "s=1" });
    if (req.url.includes("autoBootstrap")) return j(200, { json: { orgId: `o${upstreamN}`, workspaceId: "w", agentId: `a${upstreamN}` } });
    if (req.url.includes("apiKey/create")) return j(200, { json: { key: `ctx_gen${upstreamN}_${"x".repeat(20)}` } });
    if (req.url.includes("checkAccess")) return j(200, { json: { balance: 600 } });
    j(404, {});
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
});

after(() => upstream?.close());

const TOKEN = "test-token";

/** Boot a full PoolService + Express app on an ephemeral port. */
async function boot({ token = TOKEN, withMail = true } = {}) {
  const cfg = structuredClone(baseConfig);
  cfg.pool.dbPath = ":memory:";
  cfg.pool.creditRefreshMin = 0;
  cfg.pool.reviveMin = 0;
  cfg.proxy.checkIntervalMin = 0;
  cfg.admin.apiToken = token;
  cfg.admin.password = "";
  cfg.admin.passwordHash = "";
  cfg.registrar.concurrency = 2;
  if (withMail) cfg.registrar.mail.baseUrl = "http://mock";

  const svc = new PoolService(cfg);
  if (withMail) {
    svc.mail = {
      createMailbox: async (n) => ({ address: `${n}@t.local`, id: n, token: "x" }),
      waitForOtp: async () => "123456",
      describe: () => "mock",
    };
    svc.deps.mail = svc.mail;
  }
  svc.deps.config.baseUrl = upstreamUrl;
  svc.deps.config.backoffBaseMs = 5;
  svc.deps.config.backoffMaxMs = 20;
  svc.start();

  const app = express();
  app.use(express.json());
  app.use("/api", svc.router());
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  return {
    svc, base,
    api: (path, opts = {}) => fetch(base + path, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...opts.headers },
    }),
    async close() { srv.close(); await svc.stop(); },
  };
}

function seedActive(store, n, credits = 600) {
  for (let i = 0; i < n; i++) {
    const a = store.createAccount({ email: `s${i}-${Math.random()}@x`, password: "p" });
    Object.assign(a, {
      ctx_key: `ctx_seed${i}_${"y".repeat(20)}`, org_id: "o", credits, status: Status.ACTIVE,
    });
    store.updateAccount(a);
  }
}

describe("auth", () => {
  test("health is public; everything else needs a token", async () => {
    const t = await boot();
    try {
      assert.equal((await fetch(t.base + "/api/health")).status, 200);
      assert.equal((await fetch(t.base + "/api/keys")).status, 401);
      assert.equal((await t.api("/api/keys")).status, 200);
    } finally { await t.close(); }
  });

  test("rejects a wrong token", async () => {
    const t = await boot();
    try {
      const r = await fetch(t.base + "/api/keys", { headers: { Authorization: "Bearer nope" } });
      assert.equal(r.status, 401);
    } finally { await t.close(); }
  });

  test("is open when no credential is configured", async () => {
    const t = await boot({ token: "" });
    try {
      assert.equal((await fetch(t.base + "/api/keys")).status, 200);
    } finally { await t.close(); }
  });

  test("password hashing round-trips and rejects wrong input", () => {
    const h = hashPassword("s3cret");
    assert.ok(verifyPassword("s3cret", h));
    assert.equal(verifyPassword("wrong", h), false);
    assert.equal(verifyPassword("s3cret", "garbage"), false);
  });
});

describe("keys endpoint (the relay's contract)", () => {
  test("serves every documented format", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 3);
      const json = await (await t.api("/api/keys")).json();
      assert.equal(json.count, 3);
      assert.equal(json.keys.length, 3);

      const detail = await (await t.api("/api/keys?format=detail")).json();
      assert.equal(detail.keys[0].credits, 600);
      assert.ok(detail.keys[0].key.startsWith("ctx_"));

      const plain = await (await t.api("/api/keys?format=plain")).text();
      assert.equal(plain.split("\n").length, 3);

      const env = await (await t.api("/api/keys?format=env")).text();
      assert.match(env, /^CONTEXT_API_KEY=ctx_/);
    } finally { await t.close(); }
  });

  test("excludes exhausted and under-funded accounts", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 2, 600);
      seedActive(t.svc.store, 1, 0); // below the floor
      const all = t.svc.store.listAccounts(Status.ACTIVE);
      t.svc.store.setStatus(all[0].id, Status.EXHAUSTED);
      const json = await (await t.api("/api/keys")).json();
      assert.equal(json.count, 1, "only the funded, active account should be exported");
    } finally { await t.close(); }
  });
});

describe("serialized key cache", () => {
  /**
   * The key payload is pre-serialized because JSON.stringify of 10k rows costs
   * ~3.7 ms per request — a thousand times the snapshot lookup, and the actual
   * cap on /api/keys throughput.
   *
   * Regression: the first implementation compared the cached generation BEFORE
   * calling get(). `generation` only advances inside the snapshot reload, so it
   * read the stale pre-invalidation value and happily served a key list that no
   * longer matched the pool — adding an account kept returning the old count.
   */
  test("invalidates on every kind of pool change", () => {
    const store = new Store(":memory:");
    const view = new PoolView(store, { minCredits: 5, ttlMs: 60_000 });
    const add = (i) => {
      const a = store.createAccount({ email: `k${i}@x`, password: "p" });
      Object.assign(a, { ctx_key: `ctx_k${i}_${"z".repeat(20)}`, org_id: "o", credits: 600, status: Status.ACTIVE });
      store.updateAccount(a);
      return a;
    };
    add(1); add(2);
    assert.equal(JSON.parse(view.keysJson("json")).count, 2);

    const third = add(3);
    assert.equal(JSON.parse(view.keysJson("json")).count, 3, "cache survived an insert");

    store.deleteAccount(third.id);
    assert.equal(JSON.parse(view.keysJson("json")).count, 2, "cache survived a delete");

    store.setStatus(store.listAccounts(Status.ACTIVE)[0].id, Status.EXHAUSTED);
    assert.equal(JSON.parse(view.keysJson("json")).count, 1, "cache survived a status change");
    assert.equal(JSON.parse(view.keysJson("detail")).count, 1);
    assert.equal(view.keysJson("plain").split(String.fromCharCode(10)).filter(Boolean).length, 1);
    store.close();
  });

  test("reuses the identical string when nothing changed", () => {
    const store = new Store(":memory:");
    const view = new PoolView(store, { minCredits: 5, ttlMs: 60_000 });
    seedActive(store, 3);
    const a = view.keysJson("detail");
    const b = view.keysJson("detail");
    assert.strictEqual(a, b, "should hand back the cached string, not re-serialize");
    store.close();
  });

  test("all formats stay consistent with each other", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 4);
      const json = await (await t.api("/api/keys")).json();
      const detail = await (await t.api("/api/keys?format=detail")).json();
      const plain = (await (await t.api("/api/keys?format=plain")).text()).split(String.fromCharCode(10)).filter(Boolean);
      const env = await (await t.api("/api/keys?format=env")).text();
      assert.equal(json.count, 4);
      assert.equal(detail.count, 4);
      assert.equal(plain.length, 4);
      assert.deepEqual(detail.keys.map((k) => k.key), json.keys);
      assert.deepEqual(plain, json.keys);
      assert.equal(env.trim(), `CONTEXT_API_KEY=${json.keys.join(",")}`);
    } finally { await t.close(); }
  });
});

describe("cache coherency", () => {
  /**
   * Regression: registration wrote through `store` directly while the API read
   * through the snapshot view, so a batch could complete successfully and
   * `/api/stats` would keep reporting an empty pool for the whole TTL.
   *
   * Fixed by making the store announce its own mutations rather than trusting
   * every call site to remember to invalidate.
   */
  test("a direct store write invalidates the snapshot", () => {
    const store = new Store(":memory:");
    const view = new PoolView(store, { minCredits: 5, ttlMs: 60_000 });
    assert.equal(view.stats().total, 0);
    seedActive(store, 1);
    assert.equal(view.stats().total, 1, "snapshot did not see a direct store write");
    assert.equal(view.activeKeys().length, 1);
    store.close();
  });

  /** touchKey fires per request; invalidating there would defeat the cache. */
  test("touchKey does NOT invalidate", () => {
    const store = new Store(":memory:");
    const view = new PoolView(store, { minCredits: 5, ttlMs: 60_000 });
    seedActive(store, 1);
    view.keyCredits();
    const gen = view.views.get("keyCredits").generation;
    for (let i = 0; i < 200; i++) store.touchKey("ctx_seed0_" + "y".repeat(20));
    view.keyCredits();
    assert.equal(view.views.get("keyCredits").generation, gen, "cache was blown by touchKey");
    store.close();
  });
});

describe("registration API", () => {
  test("runs a batch and exposes the result", async () => {
    const t = await boot();
    try {
      const start = await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 3 }) });
      assert.equal(start.status, 202);
      await new Promise((r) => {
        const h = (e) => { if (e.event === "done") { t.svc.jobs.off("event", h); r(); } };
        t.svc.jobs.on("event", h);
      });
      assert.equal(t.svc.view.stats().active, 3);
      assert.equal((await (await t.api("/api/keys")).json()).count, 3);
    } finally { await t.close(); }
  });

  test("refuses a second concurrent job", async () => {
    const t = await boot();
    try {
      await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 2 }) });
      const dup = await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 1 }) });
      assert.equal(dup.status, 409);
    } finally { await t.close(); }
  });

  test("validates count", async () => {
    const t = await boot();
    try {
      for (const count of [0, -1, 101, "five"]) {
        const r = await t.api("/api/register", { method: "POST", body: JSON.stringify({ count }) });
        assert.equal(r.status, 400, `count=${count} should be rejected`);
      }
    } finally { await t.close(); }
  });

  test("returns 412 when mail is not configured", async () => {
    const t = await boot({ withMail: false });
    try {
      const r = await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 1 }) });
      assert.equal(r.status, 412);
    } finally { await t.close(); }
  });

  test("streams SSE and terminates on done", async () => {
    const t = await boot();
    try {
      await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 2 }) });
      const res = await t.api("/api/register/stream");
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "", events = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const m of buf.matchAll(/^event: (\w+)$/gm)) events.push(m[1]);
        buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
      }
      const kinds = new Set(events);
      assert.ok(kinds.has("start") && kinds.has("progress") && kinds.has("done"));
    } finally { await t.close(); }
  });
});

describe("usage ingest", () => {
  test("links masked keys to accounts", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 1);
      const key = t.svc.store.listAccounts(Status.ACTIVE)[0].ctx_key;
      await t.api("/api/usage/ingest", {
        method: "POST",
        body: JSON.stringify({
          per_key: { [maskKey(key)]: { requests: 7, totalTokens: 900, costUsd: 2.5 } },
          total: { requests: 7 },
        }),
      });
      const usage = await (await t.api("/api/usage")).json();
      // account_id removes the two-language masked-string join the old schema
      // depended on.
      assert.equal(usage.per_key[0].account_id, 1);
      assert.equal(usage.per_key[0].requests, 7);
      assert.equal(usage.total_balance, 600);
    } finally { await t.close(); }
  });
});

describe("accounts + safety", () => {
  test("never exposes session cookies", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 1);
      const a = t.svc.store.listAccounts(Status.ACTIVE)[0];
      t.svc.store.updateAccount({ ...a, session_cookies: "SECRET=abc" });
      const body = await (await t.api("/api/accounts")).text();
      assert.ok(!body.includes("SECRET=abc"), "live session credential leaked to the API");
      assert.match(body, /has_cookies/);
    } finally { await t.close(); }
  });

  test("bulk delete refuses to touch active accounts", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 2);
      const r = await t.api("/api/accounts?status=active", { method: "DELETE" });
      assert.equal(r.status, 400, "a mistyped query must not be able to wipe working keys");
      assert.equal(t.svc.view.stats().active, 2);
    } finally { await t.close(); }
  });
});

describe("autofill API", () => {
  test("reports status and honours the gates", async () => {
    const t = await boot();
    try {
      seedActive(t.svc.store, 10, 600); // 6000 credits, above the water mark
      const status = await (await t.api("/api/autofill/status")).json();
      assert.equal(status.currentCredits, 6000);
      const check = await (await t.api("/api/autofill/check", { method: "POST" })).json();
      assert.equal(check.started, false);
      assert.equal(check.skip, "disabled"); // default config has it off
    } finally { await t.close(); }
  });

  test("rejects a policy that would thrash", async () => {
    const t = await boot();
    try {
      const r = await t.api("/api/autofill", {
        method: "PUT",
        body: JSON.stringify({ enabled: true, minCredits: 5000, targetCredits: 1000 }),
      });
      assert.equal(r.status, 400);
      assert.match((await r.json()).error, /必须大于/);
    } finally { await t.close(); }
  });
});

describe("runtime settings", () => {
  /**
   * Mail credentials are the setting most likely to be wrong on a fresh
   * install, and registration is unusable without them. Requiring a file edit
   * plus a restart to fix a typo is a poor loop, so they are editable at
   * runtime, persisted in the DB, and applied without a restart.
   */
  test("exposes masked settings", async () => {
    const t = await boot({ withMail: false });
    try {
      const s = await (await t.api("/api/settings")).json();
      assert.equal(s.status.mailReady, false, "no mail configured, so not ready");
      assert.ok(s.mail.provider);
      assert.equal(typeof s.registrar.concurrency, "number");
      assert.equal(s.mail.adminAuth, "", "unset secret must be empty, not masked");
    } finally { await t.close(); }
  });

  test("saving mail config hot-reloads the provider", async () => {
    const t = await boot({ withMail: false });
    try {
      assert.equal(t.svc.mail, null);
      const r = await (await t.api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          mail: { provider: "cfmail", baseUrl: "https://mail.test", adminAuth: "pw", domain: "t.com" },
        }),
      })).json();
      assert.equal(r.status.mailReady, true);
      assert.ok(t.svc.mail, "provider must be live without a restart");
      // The JobRunner holds deps by reference; a stale mail handle there would
      // make registration keep failing after a successful save.
      assert.ok(t.svc.deps.mail, "deps.mail not refreshed");
    } finally { await t.close(); }
  });

  test("never returns secrets in plaintext", async () => {
    const t = await boot();
    try {
      await t.api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ mail: { baseUrl: "https://m.test", adminAuth: "SUPERSECRET", domain: "d" } }),
      });
      const body = await (await t.api("/api/settings")).text();
      assert.ok(!body.includes("SUPERSECRET"), "secret leaked to the API");
      assert.match(body, /adminAuthSet/);
    } finally { await t.close(); }
  });

  /** The UI only ever receives masked placeholders. */
  test("a masked secret means keep, not clear", async () => {
    const t = await boot();
    try {
      await t.api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ mail: { baseUrl: "https://m.test", adminAuth: "realpw", domain: "d" } }),
      });
      const r = await (await t.api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ mail: { domain: "other.com", adminAuth: "********" } }),
      })).json();
      assert.equal(r.mail.adminAuthSet, true, "editing another field wiped the credential");
      assert.equal(r.mail.domain, "other.com");
    } finally { await t.close(); }
  });

  test("settings survive a restart", async () => {
    const cfg = structuredClone(baseConfig);
    cfg.pool.dbPath = "data/test-settings.db";
    cfg.pool.creditRefreshMin = 0;
    cfg.pool.reviveMin = 0;
    cfg.proxy.checkIntervalMin = 0;
    const { rmSync } = await import("node:fs");
    const clean = () => ["", "-wal", "-shm"].forEach((x) =>
      rmSync(cfg.pool.dbPath + x, { force: true }));
    clean();
    try {
      const a = new PoolService(cfg);
      a.updateSettings({ mail: { provider: "vmail", baseUrl: "https://m", apiKey: "k", domain: "d" },
                         registrar: { concurrency: 9 } });
      await a.stop();

      const b = new PoolService(cfg);
      const v = b.settingsView();
      assert.equal(v.mail.provider, "vmail");
      assert.equal(v.mail.apiKeySet, true);
      // Types must round-trip: a stored "9" becoming the string "9" would break
      // the semaphore that consumes it.
      assert.strictEqual(v.registrar.concurrency, 9);
      assert.equal(v.status.mailReady, true);
      await b.stop();
    } finally { clean(); }
  });

  /**
   * Regression: only the mail/registrar/cache sections were persisted. The
   * WebUI also edits the autofill policy and the proxy toggle, but those went
   * through Autofiller#setConfig / ProxyPool#setEnabled, which assign a field
   * and nothing else — so every change was silently lost on restart and the
   * pool reverted to the .env defaults. `enabled` reverting to false is the
   * damaging one: automation just stops, with the UI having reported success.
   */
  test("autofill policy and proxy toggle survive a restart", async () => {
    const cfg = structuredClone(baseConfig);
    cfg.pool.dbPath = "data/test-autofill.db";
    cfg.pool.creditRefreshMin = 0;
    cfg.pool.reviveMin = 0;
    cfg.proxy.checkIntervalMin = 0;
    cfg.autofill.enabled = false; // .env default we must prove we overrode
    const { rmSync } = await import("node:fs");
    const clean = () => ["", "-wal", "-shm"].forEach((x) =>
      rmSync(cfg.pool.dbPath + x, { force: true }));
    clean();
    try {
      const a = new PoolService(cfg);
      a.saveAutofill({
        enabled: true, minCredits: 7777, targetCredits: 33333,
        dailyCap: 42, maxPerRun: 7, window: "01:00-07:00",
      });
      a.saveProxyEnabled(true);
      await a.stop();

      const b = new PoolService(cfg);
      const s = b.autofill.status();
      assert.equal(s.enabled, true, "autofill 开关未持久化");
      assert.strictEqual(s.minCredits, 7777);
      assert.strictEqual(s.targetCredits, 33333);
      assert.strictEqual(s.dailyCap, 42);
      assert.strictEqual(s.maxPerRun, 7);
      assert.equal(b.proxies.enabled, true, "代理开关未持久化");
      await b.stop();
    } finally { clean(); }
  });

  /**
   * The window is stored as a string but held as a parsed {ok,start,end,raw}
   * object. Assigning the raw string onto the config left `ok` undefined, and
   * inWindow() treats a falsy `ok` as "no window" — so the schedule silently
   * stopped applying while the UI still displayed it.
   */
  test("autofill window round-trips as a parsed window, not a string", async () => {
    const cfg = structuredClone(baseConfig);
    cfg.pool.dbPath = "data/test-window.db";
    cfg.pool.creditRefreshMin = 0;
    cfg.pool.reviveMin = 0;
    cfg.proxy.checkIntervalMin = 0;
    const { rmSync } = await import("node:fs");
    const clean = () => ["", "-wal", "-shm"].forEach((x) =>
      rmSync(cfg.pool.dbPath + x, { force: true }));
    clean();
    try {
      const a = new PoolService(cfg);
      a.saveAutofill({ enabled: true, window: "01:00-07:00" });
      // In-memory shape must already be parsed, not the raw string.
      assert.equal(typeof a.settings.autofill.window, "object");
      assert.equal(a.settings.autofill.window.ok, true);
      await a.stop();

      const b = new PoolService(cfg);
      const w = b.settings.autofill.window;
      assert.equal(typeof w, "object", "重载后 window 退化为字符串，时段限制会失效");
      assert.equal(w.ok, true);
      assert.equal(w.raw, "01:00-07:00");
      assert.strictEqual(w.start, 60);   // 01:00
      assert.strictEqual(w.end, 420);    // 07:00
      // The API surface still reports the human-readable form.
      assert.equal(b.autofill.status().window, "01:00-07:00");
      await b.stop();
    } finally { clean(); }
  });

  test("register is gated on the LIVE provider, not boot config", async () => {
    const t = await boot({ withMail: false });
    try {
      assert.equal((await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 1 }) })).status, 412);
      await t.api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ mail: { provider: "cfmail", baseUrl: "https://m", adminAuth: "p", domain: "d" } }),
      });
      // Same process, no restart: the 412 must clear.
      const r = await t.api("/api/register", { method: "POST", body: JSON.stringify({ count: 1 }) });
      assert.equal(r.status, 202);
      t.svc.jobs.cancel();
    } finally { await t.close(); }
  });

  test("test-mail reports a usable error for an unreachable host", async () => {
    const t = await boot();
    try {
      const r = await (await t.api("/api/settings/test-mail", {
        method: "POST",
        body: JSON.stringify({ mail: { provider: "cfmail", baseUrl: "http://127.0.0.1:1", adminAuth: "x", domain: "d" } }),
      })).json();
      assert.equal(r.ok, false);
      // "fetch failed" alone tells an operator nothing actionable.
      assert.ok(r.error.includes("无法连接"), `unhelpful error: ${r.error}`);
    } finally { await t.close(); }
  });
});

describe("service lifecycle", () => {
  test("stop() clears timers so the process can exit", async () => {
    const t = await boot();
    assert.ok(t.svc.timers.length > 0, "expected background tickers");
    await t.close();
    assert.equal(t.svc.timers.length, 0);
    assert.equal(t.svc.started, false);
  });
});

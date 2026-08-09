/**
 * Pool business-logic tests: registration, credit reconciliation, autofill.
 *
 * Fully offline — a mock upstream plus an in-memory DB. No network, no credits,
 * no real accounts. That is only possible because `baseUrl` and the backoff
 * timings are injectable; hardcoding them would make this layer testable only
 * by spending money.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Store, Status } from "../src/pool/store.mjs";
import { ProxyPool } from "../src/pool/proxy.mjs";
import { registerOne, registerBatch, JobRunner, CREDITS_PER_ACCOUNT } from "../src/pool/registrar.mjs";
import { refreshOne, refreshAll, restoreFunded, reportBadKey, Outcome } from "../src/pool/credits.mjs";
import { Autofiller, Skip } from "../src/pool/autofill.mjs";
import { extractOtp } from "../src/pool/mail.mjs";

let srv, baseUrl;
/** Per-test upstream behaviour. */
let handler = () => {};

before(async () => {
  srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.json = (code, obj, hdr = {}) => {
        res.writeHead(code, { "Content-Type": "application/json", ...hdr });
        res.end(JSON.stringify(obj));
      };
      handler(req, res, body);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${srv.address().port}`;
});

after(() => srv?.close());

/** Upstream where every step succeeds. */
function happyPath() {
  let n = 0;
  return (req, res) => {
    if (req.url.includes("sign-up")) return res.json(200, { user: { id: `u${++n}` } });
    if (req.url.includes("sign-in")) return res.json(200, { token: "t" }, { "Set-Cookie": "s=1" });
    if (req.url.includes("autoBootstrap")) return res.json(200, { json: { orgId: `o${n}`, workspaceId: "w", agentId: `a${n}` } });
    if (req.url.includes("apiKey/create")) return res.json(200, { json: { key: `ctx_key_${n}_abcd` } });
    if (req.url.includes("checkAccess")) return res.json(200, { json: { balance: 600 } });
    res.json(404, {});
  };
}

function makeDeps(store, overrides = {}) {
  return {
    store,
    proxies: new ProxyPool(store, { enabled: false }),
    mail: {
      createMailbox: async (name) => ({ address: `${name}@t.local`, id: name, token: "x" }),
      waitForOtp: async () => "123456",
      describe: () => "mock",
    },
    config: {
      accountPassword: "", keyName: "t", skipOtp: true, otpTimeoutSec: 10,
      powEnabled: false, minUsableCredits: 5,
      baseUrl, backoffBaseMs: 5, backoffMaxMs: 20,
      ...overrides,
    },
  };
}

const waitForDone = (jobs) =>
  new Promise((resolve) => {
    const h = (e) => { if (e.event === "done") { jobs.off("event", h); resolve(); } };
    jobs.on("event", h);
  });

describe("mail", () => {
  test("extracts OTP, preferring codes near verification wording", () => {
    assert.equal(extractOtp("Your verification code is 123456"), "123456");
    assert.equal(extractOtp("<strong>654321</strong>"), "654321");
    assert.equal(extractOtp("987654 is your code"), "987654");
    // A bare 6-digit run is the last resort, not the first guess: order ids and
    // years would otherwise win over the real code.
    assert.equal(extractOtp("Order 555000 placed. Your code: 111222"), "111222");
    assert.equal(extractOtp("no digits here"), null);
    assert.equal(extractOtp(""), null);
  });
});

describe("registration", () => {
  beforeEach(() => { handler = happyPath(); });

  test("registers an account end to end", async () => {
    const store = new Store(":memory:");
    const acct = await registerOne(makeDeps(store));
    assert.equal(acct.status, Status.ACTIVE);
    assert.match(acct.ctx_key, /^ctx_/);
    assert.equal(acct.credits, 600);
    assert.ok(acct.session_cookies, "session cookie must be persisted for cheap refresh");
    store.close();
  });

  test("persists a failed row instead of losing the attempt", async () => {
    handler = (req, res) => res.json(400, { message: "rejected" });
    const store = new Store(":memory:");
    await assert.rejects(() => registerOne(makeDeps(store)));
    const rows = store.listAccounts();
    // The row is created BEFORE the first network call precisely so a failure
    // is visible rather than being a silently burned mailbox.
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, Status.FAILED);
    assert.match(rows[0].error, /sign-up/);
    store.close();
  });

  test("keeps the key when only the credit lookup fails", async () => {
    const base = happyPath();
    handler = (req, res) => {
      if (req.url.includes("checkAccess")) return res.json(500, { e: "down" });
      base(req, res);
    };
    const store = new Store(":memory:");
    const acct = await registerOne(makeDeps(store));
    // Discarding a freshly minted key because a metering endpoint blipped would
    // waste the mailbox and the signup entirely.
    assert.equal(acct.status, Status.ACTIVE);
    assert.match(acct.ctx_key, /^ctx_/);
    assert.equal(acct.credits, CREDITS_PER_ACCOUNT, "should fall back to the standard grant");
    store.close();
  });

  test("aborts the batch when the mail provider is down", async () => {
    const store = new Store(":memory:");
    const deps = makeDeps(store);
    deps.mail.createMailbox = async () => { throw new Error("mail unreachable"); };
    const summary = await registerBatch(deps, 5, { concurrency: 2, maxRetries: 1 });
    // Mail being down fails identically for every account; retrying all five
    // just burns time. No rows should be created at all.
    assert.equal(summary.succeeded, 0);
    assert.equal(store.listAccounts().length, 0);
    store.close();
  });

  test("recovers from transient failures within a batch", async () => {
    let n = 0;
    const base = happyPath();
    handler = (req, res) => {
      if (req.url.includes("sign-up") && ++n % 3 === 0) return res.json(503, { e: "flaky" });
      base(req, res);
    };
    const store = new Store(":memory:");
    const summary = await registerBatch(makeDeps(store), 6, { concurrency: 3, maxRetries: 3 });
    assert.equal(summary.succeeded, 6, "retries should absorb transient upstream failures");
    assert.equal(new Set(store.activeKeys(0)).size, 6, "keys must be unique");
    store.close();
  });

  test("honours the concurrency limit", async () => {
    let peak = 0, cur = 0;
    const base = happyPath();
    handler = (req, res) => {
      if (req.url.includes("sign-up")) {
        cur++; peak = Math.max(peak, cur);
        return setTimeout(() => { cur--; base(req, res); }, 15);
      }
      base(req, res);
    };
    const store = new Store(":memory:");
    await registerBatch(makeDeps(store), 8, { concurrency: 2, maxRetries: 0 });
    assert.ok(peak <= 2, `peak in-flight signups was ${peak}, limit was 2`);
    store.close();
  });
});

describe("JobRunner", () => {
  beforeEach(() => { handler = happyPath(); });

  test("is single-slot", async () => {
    const store = new Store(":memory:");
    const jobs = new JobRunner(makeDeps(store));
    assert.equal(jobs.start(1, { concurrency: 1 }), true);
    // The shared slot is what stops autofill and a manual UI run from
    // double-spending the egress pool and mail quota.
    assert.equal(jobs.start(1), false, "a second job must be refused");
    await waitForDone(jobs);
    store.close();
  });

  test("emits a replayable event stream", async () => {
    const store = new Store(":memory:");
    const jobs = new JobRunner(makeDeps(store));
    jobs.start(2, { concurrency: 2 });
    await waitForDone(jobs);
    const kinds = new Set(jobs.backlog().map((e) => e.event));
    assert.ok(kinds.has("start") && kinds.has("progress") && kinds.has("done"));
    const s = jobs.snapshot();
    assert.equal(s.running, false);
    assert.equal(s.succeeded, 2);
    store.close();
  });

  test("target mode fills the credit gap", async () => {
    const store = new Store(":memory:");
    const jobs = new JobRunner(makeDeps(store));
    jobs.startTarget(1200, { concurrency: 2 });
    await waitForDone(jobs);
    assert.ok(store.stats().credits >= 1200, `got ${store.stats().credits}`);
    store.close();
  });

  test("target mode stops after two unproductive rounds", async () => {
    handler = (req, res) => res.json(503, { e: "down" });
    const store = new Store(":memory:");
    const jobs = new JobRunner(makeDeps(store));
    jobs.startTarget(6000, { concurrency: 2, maxRetries: 0 });
    await waitForDone(jobs);
    const logs = jobs.backlog().filter((e) => e.event === "log").map((e) => e.data.line).join("\n");
    assert.match(logs, /连续两轮无新增积分/);
    store.close();
  });
});

describe("credit reconciliation", () => {
  const seed = (store, email, status = Status.ACTIVE, cookies = "s=1") => {
    const a = store.createAccount({ email, password: "p" });
    Object.assign(a, { org_id: "o", ctx_key: `ctx_${email}`, credits: 600, status, session_cookies: cookies });
    store.updateAccount(a);
    return store.getAccount(a.id);
  };

  test("funded accounts stay active", async () => {
    handler = (req, res) => res.json(200, { json: { balance: 600 } });
    const store = new Store(":memory:");
    const r = await refreshOne(makeDeps(store), seed(store, "a@x"));
    assert.equal(r.outcome, Outcome.ACTIVE);
    store.close();
  });

  test("a zero balance marks the account exhausted", async () => {
    handler = (req, res) => res.json(200, { json: { balance: 0 } });
    const store = new Store(":memory:");
    const a = seed(store, "b@x");
    assert.equal((await refreshOne(makeDeps(store), a)).outcome, Outcome.EXHAUSTED);
    assert.equal(store.getAccount(a.id).status, Status.EXHAUSTED);
    store.close();
  });

  test("an exhausted account revives when credits return", async () => {
    handler = (req, res) => res.json(200, { json: { balance: 600 } });
    const store = new Store(":memory:");
    const a = seed(store, "c@x", Status.EXHAUSTED);
    assert.equal((await refreshOne(makeDeps(store), a)).outcome, Outcome.ACTIVE);
    assert.equal(store.getAccount(a.id).status, Status.ACTIVE);
    store.close();
  });

  test("rejected credentials delete the account", async () => {
    // Deleted, not marked disabled. A disabled row keeps being picked up by
    // every later refresh, and each attempt costs a sign-in — which now costs
    // a captcha solve. Removal is the only state that stops the spend.
    handler = (req, res) => res.json(401, { e: "INVALID_USERNAME_OR_PASSWORD" });
    const store = new Store(":memory:");
    const a = seed(store, "d@x", Status.ACTIVE, ""); // no cookie → sign-in path
    const r = await refreshOne(makeDeps(store), a);
    assert.equal(r.outcome, Outcome.DISABLED);
    assert.equal(r.deleted, true);
    assert.equal(store.getAccount(a.id), null, "失效账号应被删除");
    store.close();
  });

  /**
   * THE load-bearing invariant. An upstream outage must never mass-retire the
   * pool: `activeKeys()` would empty and the relay would 503 with a database
   * full of perfectly good keys.
   */
  test("an upstream outage leaves every status unchanged", async () => {
    handler = (req, res) => res.json(500, { e: "server error" });
    const store = new Store(":memory:");
    const accounts = Array.from({ length: 10 }, (_, i) => seed(store, `m${i}@x`));
    const tally = await refreshAll(makeDeps(store), accounts, { concurrency: 5 });
    assert.equal(tally.transient, 10);
    assert.equal(tally.exhausted, 0, "a 5xx must never mean exhausted");
    assert.equal(tally.disabled, 0);
    assert.equal(store.stats().active, 10, "the whole pool must survive an outage");
    store.close();
  });

  test("accounts without org_id are transient, not failures", async () => {
    const store = new Store(":memory:");
    const a = store.createAccount({ email: "n@x", password: "p" });
    assert.equal((await refreshOne(makeDeps(store), a)).outcome, Outcome.TRANSIENT);
    store.close();
  });

  test("restoreFunded promotes only accounts above the floor", () => {
    const store = new Store(":memory:");
    for (const [email, credits] of [["rich@x", 600], ["poor@x", 0]]) {
      const a = store.createAccount({ email, password: "p" });
      Object.assign(a, { credits, status: Status.EXHAUSTED, ctx_key: `ctx_${email}` });
      store.updateAccount(a);
    }
    assert.equal(restoreFunded(store, 5), 1);
    assert.equal(store.stats().active, 1);
    store.close();
  });

  test("a relay 401 report disables immediately", async () => {
    const store = new Store(":memory:");
    const a = seed(store, "r@x");
    const out = await reportBadKey(makeDeps(store), a.ctx_key, "HTTP 401 unauthorized");
    assert.equal(out.outcome, Outcome.DISABLED);
    store.close();
  });

  test("a vague relay report is re-probed, not trusted", async () => {
    handler = (req, res) => res.json(200, { json: { balance: 600 } });
    const store = new Store(":memory:");
    const a = seed(store, "r2@x");
    const out = await reportBadKey(makeDeps(store), a.ctx_key, "some error");
    // One failed relay request is far weaker evidence than an authoritative
    // balance read — trusting it would retire funded accounts.
    assert.equal(out.outcome, Outcome.ACTIVE);
    assert.equal(store.getAccount(a.id).status, Status.ACTIVE);
    store.close();
  });
});

describe("autofill", () => {
  const cfg = (over = {}) => ({
    enabled: true, minCredits: 3000, targetCredits: 12_000, dailyCap: 50, maxPerRun: 20,
    window: { ok: false }, backoffBaseMin: 30, backoffMaxMin: 480, ...over,
  });
  const fill = (store, over) => {
    const jobs = new JobRunner(makeDeps(store));
    return { jobs, af: new Autofiller({ store, jobs }, cfg(over)) };
  };
  const seedCredits = (store, n, credits) => {
    for (let i = 0; i < n; i++) {
      const a = store.createAccount({ email: `s${i}-${Math.random()}@x`, password: "p" });
      Object.assign(a, { ctx_key: `ctx_s${i}`, org_id: "o", credits, status: Status.ACTIVE });
      store.updateAccount(a);
    }
  };

  test("skips when disabled", () => {
    const store = new Store(":memory:");
    assert.equal(fill(store, { enabled: false }).af.check(), Skip.DISABLED);
    store.close();
  });

  test("skips when credits are healthy", () => {
    const store = new Store(":memory:");
    seedCredits(store, 10, 600); // 6000 > 3000
    assert.equal(fill(store).af.check(), Skip.ABOVE_WATER);
    store.close();
  });

  test("skips outside the configured window", () => {
    const store = new Store(":memory:");
    seedCredits(store, 1, 100);
    const now = new Date();
    const start = (now.getHours() + 2) % 24;
    const w = { ok: true, start: start * 60, end: start * 60 + 30, raw: "future" };
    assert.equal(fill(store, { window: w }).af.check(), Skip.WINDOW);
    store.close();
  });

  test("respects the rolling daily cap", () => {
    const store = new Store(":memory:");
    seedCredits(store, 4, 0); // 4 created just now, 0 credits
    assert.equal(fill(store, { dailyCap: 3 }).af.check(), Skip.DAILY_CAP);
    store.close();
  });

  test("counts failed registrations against the cap", () => {
    const store = new Store(":memory:");
    for (let i = 0; i < 3; i++) {
      const a = store.createAccount({ email: `f${i}@x`, password: "p" });
      store.setStatus(a.id, Status.FAILED, "boom");
    }
    // A failed attempt still burned a mailbox and an exit IP.
    assert.equal(fill(store, { dailyCap: 2 }).af.check(), Skip.DAILY_CAP);
    store.close();
  });

  test("stands down while another job holds the slot", () => {
    handler = happyPath();
    const store = new Store(":memory:");
    seedCredits(store, 1, 100);
    const { jobs, af } = fill(store);
    jobs.start(1, { concurrency: 1 });
    assert.equal(af.check(), Skip.JOB_RUNNING);
    store.close();
  });

  test("backoff blocks subsequent checks", () => {
    const store = new Store(":memory:");
    seedCredits(store, 1, 100);
    const { af } = fill(store);
    af.backoffUntil = Date.now() + 3600_000;
    assert.equal(af.check(), Skip.BACKOFF);
    store.close();
  });

  test("changing the policy clears the backoff", () => {
    const store = new Store(":memory:");
    const { af } = fill(store);
    af.backoffUntil = Date.now() + 3600_000;
    af.consecutiveFailures = 3;
    af.setConfig(cfg({ minCredits: 5000 }));
    assert.equal(af.backoffUntil, 0);
    assert.equal(af.consecutiveFailures, 0);
    store.close();
  });

  test("maxPerRun caps the target", () => {
    handler = happyPath();
    const store = new Store(":memory:");
    seedCredits(store, 1, 100);
    const { af } = fill(store, { maxPerRun: 2, targetCredits: 100_000 });
    assert.equal(af.check(), Skip.NONE);
    assert.equal(af.lastTarget, 100 + 2 * CREDITS_PER_ACCOUNT);
    store.close();
  });

  test("remaining daily budget caps the target", () => {
    handler = happyPath();
    const store = new Store(":memory:");
    seedCredits(store, 3, 100); // 3 created today, 300 credits
    const { af } = fill(store, { maxPerRun: 100, dailyCap: 4, targetCredits: 100_000 });
    assert.equal(af.check(), Skip.NONE);
    assert.equal(af.lastTarget, 300 + 1 * CREDITS_PER_ACCOUNT, "only 1 account of headroom left");
    store.close();
  });

  test("status explains why nothing is happening", () => {
    const store = new Store(":memory:");
    seedCredits(store, 10, 600);
    const { af } = fill(store);
    af.check();
    const s = af.status();
    assert.equal(s.lastSkip, Skip.ABOVE_WATER);
    assert.equal(s.currentCredits, 6000);
    assert.equal(s.registeredToday, 10);
    store.close();
  });
});

describe("求解浏览器跨账号复用", () => {
  test("传入的会话不得被 registerOne 关闭", async () => {
    // The batch owns the session; closing it inside registerOne would kill the
    // browser the remaining accounts still need, and every later captcha would
    // fail. Only a session registerOne created itself may be closed.
    const { registerOne } = await import("../src/pool/registrar.mjs");
    let closed = 0;
    const shared = { solve: async () => "TOKEN", close: async () => { closed++; } };

    const store = new Store(":memory:");
    const deps = {
      store,
      // Fails at the mailbox step, which is the earliest exit — even that path
      // must leave the shared session alone.
      mail: { createMailbox: async () => { throw new Error("mail down"); }, maxLocalLen: 24 },
      proxies: { next: () => ({ proxy: null, dispatcher: null, label: "d" }), report() {} },
      config: { captcha: { mode: "browser", siteKey: "0xK" }, keyName: "k" },
    };
    await registerOne(deps, { captchaSession: shared }).catch(() => {});
    assert.equal(closed, 0, "共享会话被误关闭");
    store.close();
  });
});

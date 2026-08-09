/**
 * Store + migration + proxy-pool tests.
 *
 * These are offline (in-memory SQLite, unreachable proxies) and safe to run
 * anywhere: `node --test test/pool.test.mjs`.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Store, Status, ProxyState, maskKey } from "../src/pool/store.mjs";
import { migrate } from "../src/pool/migrate.mjs";
import { ProxyPool, validate, parseList, redact, dispatcherFor } from "../src/pool/proxy.mjs";

const OLD_DB = "../account-pool/backend/data/pool.db";

function seeded() {
  const s = new Store(":memory:");
  const a = s.createAccount({ email: "a@x.com", password: "pw" });
  Object.assign(a, {
    ctx_key: "ctx_abcdefgh_1234", org_id: "org", credits: 600, status: Status.ACTIVE,
  });
  s.updateAccount(a);
  return { s, a };
}

describe("store", () => {
  test("active key queries respect the credit floor", () => {
    const { s, a } = seeded();
    assert.deepEqual(s.activeKeys(5), [a.ctx_key]);
    assert.deepEqual(s.activeKeys(601), [], "above-balance floor should exclude");
    s.close();
  });

  test("exhausted accounts are never exported", () => {
    const { s, a } = seeded();
    s.setStatus(a.id, Status.EXHAUSTED);
    assert.deepEqual(s.activeKeys(0), []);
    s.close();
  });

  test("touchKey records last_used_at (new in v2)", () => {
    const { s, a } = seeded();
    assert.equal(s.getAccount(a.id).last_used_at, null);
    s.touchKey(a.ctx_key);
    assert.ok(s.getAccount(a.id).last_used_at, "last_used_at should be set");
    s.close();
  });

  /**
   * The relay reports a since-boot total. A value that DROPS means the relay
   * restarted, and the whole new reading is the delta — otherwise a restart
   * would rewind the lifetime figure or double-count it.
   */
  test("cost_usd accumulates across relay restarts", () => {
    const s = new Store(":memory:");
    const push = (c) => s.upsertKeyUsage([{ maskedKey: "k", costUsd: c }]);
    push(1.5);
    assert.equal(s.sumCostUsd(), 1.5, "first push must not be discarded");
    push(2.0);
    assert.equal(s.sumCostUsd(), 2.0);
    push(0.3); // counter reset
    assert.equal(Number(s.sumCostUsd().toFixed(2)), 2.3);
    push(0.9);
    assert.equal(Number(s.sumCostUsd().toFixed(2)), 2.9);
    s.close();
  });

  test("countCreatedSince includes failures", () => {
    const s = new Store(":memory:");
    const a = s.createAccount({ email: "f@x.com", password: "p" });
    s.setStatus(a.id, Status.FAILED, "boom");
    // A failed registration still burned a mailbox and an exit IP, so the
    // autofill daily cap must charge for it.
    assert.equal(s.countCreatedSince("1970-01-01 00:00:00"), 1);
    assert.equal(s.countCreatedSince("2999-01-01 00:00:00"), 0);
    s.close();
  });

  test("restoreFundedExhausted revives only funded rows", () => {
    const s = new Store(":memory:");
    for (const [email, credits] of [["rich@x", 600], ["poor@x", 0]]) {
      const a = s.createAccount({ email, password: "p" });
      Object.assign(a, { credits, status: Status.EXHAUSTED, ctx_key: "ctx_" + email });
      s.updateAccount(a);
    }
    assert.equal(s.restoreFundedExhausted(5), 1);
    assert.equal(s.stats().active, 1);
    s.close();
  });

  test("maskKey is stable (usage rows are keyed by it)", () => {
    assert.equal(maskKey("ctx_abcdefgh_ijklmnop"), "ctx_abcdefgh…mnop");
    assert.equal(maskKey("short"), "short");
    assert.equal(maskKey(""), "");
  });
});

describe("migration", { skip: existsSync(OLD_DB) ? false : "old pool.db not present" }, () => {
  test("is idempotent and preserves balances", () => {
    const s = new Store(":memory:");
    const first = migrate(OLD_DB, s, { log() {} });
    const stats = s.stats();
    assert.ok(first.accounts.inserted > 0, "should import something");
    assert.equal(stats.total, first.accounts.inserted);

    const second = migrate(OLD_DB, s, { log() {} });
    assert.equal(second.accounts.inserted, 0, "re-run must not duplicate");
    assert.deepEqual(s.stats(), stats, "totals must be unchanged after re-run");
    s.close();
  });

  test("links usage rows to accounts via ctx_key", () => {
    const s = new Store(":memory:");
    const r = migrate(OLD_DB, s, { log() {} });
    if (r.keyUsage.migrated > 0) {
      // The old schema joined usage↔accounts by re-deriving a masked string in
      // two languages; v2 resolves it once into account_id.
      assert.ok(r.keyUsage.linked > 0, "expected at least one usage row to link");
    }
    s.close();
  });

  test("dry run writes nothing", () => {
    const s = new Store(":memory:");
    migrate(OLD_DB, s, { dryRun: true, log() {} });
    assert.equal(s.stats().total, 0);
    s.close();
  });
});

describe("proxy pool", () => {
  test("validate accepts supported schemes and rejects others", () => {
    for (const ok of ["http://1.2.3.4:8080", "socks5://1.2.3.4:1080", "socks5h://h:1080"]) {
      assert.equal(validate(ok).ok, true, ok);
    }
    assert.equal(validate("ftp://1.2.3.4:21").ok, false);
    assert.equal(validate("not a url").ok, false);
  });

  test("redact hides credentials", () => {
    assert.match(redact("http://user:secret@1.2.3.4:8080/"), /\*\*\*/);
    assert.doesNotMatch(redact("http://user:secret@1.2.3.4:8080/"), /secret/);
  });

  test("parseList dedupes and trims", () => {
    assert.deepEqual(parseList(" a://1 , b://2 \n b://2 "), ["a://1", "b://2"]);
    assert.deepEqual(parseList(""), []);
  });

  test("disabled pool always goes direct", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: false });
    p.add("socks5://10.0.0.1:1080");
    assert.equal(p.next().proxy, null);
    s.close();
  });

  test("falls back to direct when no proxy is usable", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true });
    // Degrading to direct beats stalling registration entirely.
    assert.equal(p.next().proxy, null);
    s.close();
  });

  test("rotates round-robin", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true });
    p.add("socks5://10.0.0.1:1080");
    p.add("socks5://10.0.0.2:1080");
    const seen = [p.next().proxy.url, p.next().proxy.url, p.next().proxy.url];
    assert.equal(seen[0], seen[2], "should cycle back");
    assert.notEqual(seen[0], seen[1], "should advance");
    s.close();
  });

  /** The specific Go-version bug this rewrite fixes. */
  test("a failed proxy leaves the rotation until its cooldown expires", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 300 });
    p.add("socks5://10.0.0.1:1080");
    p.add("socks5://10.0.0.2:1080");
    const bad = s.listProxies()[0];
    p.report(bad, false);
    const usable = s.listProxies({ onlyUsable: true }).map((x) => x.url);
    assert.equal(usable.length, 1);
    assert.ok(!usable.includes(bad.url), "cooling proxy must not be dispatched");
    s.close();
  });

  /**
   * A flat cooldown means a permanently broken proxy rejoins the rotation on a
   * fixed cycle forever, burning one real registration attempt each time.
   */
  test("cooldown grows exponentially with the failure streak", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 10, maxCooldownSec: 300, maxFailures: 0 });
    p.add("socks5://a:1080");
    const seen = [];
    for (let i = 0; i < 4; i++) {
      p.report(s.listProxies()[0], false);
      const row = s.listProxies()[0];
      seen.push(Math.round((new Date(row.cooldown_until + "Z") - Date.now()) / 1000));
    }
    // 10 → 20 → 40 → 80 (allowing a second of clock slop)
    assert.ok(seen[1] >= seen[0] * 2 - 2, `expected doubling, got ${seen}`);
    assert.ok(seen[3] >= seen[0] * 8 - 4, `expected 8x by the 4th failure, got ${seen}`);
    s.close();
  });

  test("cooldown is capped", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 60, maxCooldownSec: 120, maxFailures: 0 });
    p.add("socks5://a:1080");
    for (let i = 0; i < 8; i++) p.report(s.listProxies()[0], false);
    const secs = Math.round((new Date(s.listProxies()[0].cooldown_until + "Z") - Date.now()) / 1000);
    assert.ok(secs <= 125, `cooldown ${secs}s exceeded the 120s cap`);
    s.close();
  });

  test("a success clears the streak and the cooldown", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 60 });
    p.add("socks5://a:1080");
    p.report(s.listProxies()[0], false);
    p.report(s.listProxies()[0], false);
    assert.equal(s.listProxies()[0].consecutive_failures, 2);
    // A proxy that merely hit a rate limit must not be punished for history.
    p.report(s.listProxies()[0], true);
    const row = s.listProxies()[0];
    assert.equal(row.consecutive_failures, 0);
    assert.equal(row.cooldown_until, null);
    assert.equal(s.listProxies({ onlyUsable: true }).length, 1);
    s.close();
  });

  /**
   * Falling back to direct here would send every registration out of the host's
   * own IP — exactly what the pool exists to prevent.
   */
  test("uses the soonest-recovering proxy instead of going direct", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 60, maxFailures: 0 });
    p.add("socks5://a:1080");
    p.add("socks5://b:1080");
    s.listProxies().forEach((x) => p.report(x, false));
    assert.equal(s.listProxies({ onlyUsable: true }).length, 0, "all should be cooling");

    const pick = p.next();
    assert.ok(pick.proxy, "must not fall back to a direct connection");
    assert.match(pick.label, /冷却中/);
    s.close();
  });

  test("still goes direct when nothing is configured at all", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true });
    assert.equal(p.next().proxy, null);
    s.close();
  });

  test("auto-disables after repeated consecutive failures", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 10, maxFailures: 3 });
    p.add("socks5://a:1080");
    for (let i = 0; i < 3; i++) p.report(s.listProxies()[0], false);
    assert.equal(s.listProxies()[0].enabled, 0, "should be auto-disabled");
    // A disabled proxy is not a rotation candidate even as a fallback.
    assert.equal(p.next().proxy, null);
    s.close();
  });

  test("resetCooldown puts proxies straight back into rotation", () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 600, maxFailures: 0 });
    p.add("socks5://a:1080");
    p.add("socks5://b:1080");
    s.listProxies().forEach((x) => p.report(x, false));
    assert.equal(s.listProxies({ onlyUsable: true }).length, 0);
    assert.equal(p.resetCooldown(), 2);
    assert.equal(s.listProxies({ onlyUsable: true }).length, 2);
    s.close();
  });

  test("a healthy check clears an active cooldown", async () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, cooldownSec: 600, maxFailures: 0, log() {} });
    p.add("socks5://127.0.0.1:9");
    p.report(s.listProxies()[0], false);
    assert.ok(s.listProxies()[0].cooldown_until, "should be cooling");
    // Simulate the probe succeeding: direct evidence outranks an old penalty.
    s.recordProxyCheck(s.listProxies()[0].id, { state: ProxyState.ALIVE, exitIp: "1.2.3.4", latencyMs: 10 });
    const row = s.listProxies()[0];
    assert.equal(row.cooldown_until, null);
    assert.equal(row.consecutive_failures, 0);
    await p.close();
    s.close();
  });

  test("dispatcherFor builds distinct agents per scheme", () => {
    // Guards the two call-shape traps: Socks5ProxyAgent takes the URL
    // positionally and must NOT receive a `connect` option.
    assert.equal(dispatcherFor(null).constructor.name, "Agent");
    assert.equal(dispatcherFor("http://1.2.3.4:8080").constructor.name, "ProxyAgent");
    assert.equal(dispatcherFor("socks5://1.2.3.4:1080").constructor.name, "Socks5ProxyAgent");
  });

  /**
   * Regression guard for the worst failure mode found during the rewrite:
   * bridging socks-proxy-agent via `new Agent({connect: socksAgent})` was
   * silently ignored by undici, so traffic went DIRECT and an unreachable proxy
   * health-checked as "alive". Every registration then shared one exit IP while
   * believing it was rotating.
   */
  test("unreachable proxies are marked dead, not alive", async () => {
    const s = new Store(":memory:");
    const p = new ProxyPool(s, { enabled: true, log() {} });
    p.add("socks5://127.0.0.1:9"); // discard port: nothing listening
    p.add("http://127.0.0.1:9");
    const r = await p.checkAll();
    assert.equal(r.alive, 0, `expected 0 alive, got ${JSON.stringify(r.results)}`);
    for (const res of r.results) {
      assert.match(res.error, /ECONNREFUSED|ETIMEDOUT|timeout/i, `unhelpful error: ${res.error}`);
    }
    assert.equal(s.listProxies({ onlyUsable: true }).length, 0);
    assert.equal(s.listProxies()[0].state, ProxyState.DEAD);
    assert.equal(p.pruneDead(), 2);
    await p.close();
    s.close();
  });
});

describe("reportBadKey 复查开销", () => {
  /**
   * A 402 from the relay triggers a re-probe, and that re-probe signs in —
   * which now costs a captcha solve (~10s, real money in capsolver mode).
   *
   * For an account already written off, that solve buys nothing, and it is not
   * a one-off: the relay releases the key when its cooldown lapses, picks it
   * again, gets another 402, and reports again. Before this guard a dead
   * account burned a solve every cooldown period indefinitely.
   */
  test("已停用账号不再复查，避免重复求解人机验证", async () => {
    const { reportBadKey } = await import("../src/pool/credits.mjs");
    const { s, a: acct } = seeded();
    s.setStatus(acct.id, Status.DISABLED, "先前已判定失效");

    let signIns = 0;
    const deps = {
      store: s,
      // A real re-probe would go through these; touching either means the
      // guard failed to short-circuit.
      proxies: { next: () => { signIns++; return { proxy: null, dispatcher: null, label: "x" }; }, report() {} },
      config: { minUsableCredits: 1 },
    };

    const r = await reportBadKey(deps, acct.ctx_key, "429 rate limited");
    assert.equal(r.skipped, true);
    assert.equal(r.outcome, Status.DISABLED);
    assert.equal(r.updated, false, "已停用账号不应再产生状态变更");
    assert.equal(signIns, 0, "不得发起任何登录（每次登录都要求解人机验证）");
  });

  test("活跃账号仍然复查——不能因为省事就信任 relay 的单次失败", async () => {
    const { reportBadKey } = await import("../src/pool/credits.mjs");
    const { s, a: acct } = seeded();
    assert.equal(acct.status, Status.ACTIVE);

    let probed = false;
    const deps = {
      store: s,
      proxies: { next: () => { probed = true; return { proxy: null, dispatcher: null, label: "x" }; }, report() {} },
      config: { minUsableCredits: 1 },
    };
    await reportBadKey(deps, acct.ctx_key, "429 rate limited").catch(() => {});
    assert.ok(probed, "活跃账号必须实际复查余额，而不是直接采信上报");
  });
});

describe("402 处置", () => {
  /**
   * A 402 is the upstream itself refusing the request for lack of credits —
   * authoritative and terminal. Re-probing it was actively harmful: the probe
   * signs in, which costs a captcha solve, and the sign-in trips the upstream's
   * per-account login limiter, which then answers "401 Invalid email or
   * password" even for a correct password. So the recheck confirmed nothing and
   * mislabelled healthy-looking rows while burning solves.
   */
  test("402 直接删除账号，不复查、不求解", async () => {
    const { reportBadKey } = await import("../src/pool/credits.mjs");
    const { s, a } = seeded();
    let probed = false;
    const deps = {
      store: s,
      proxies: { next: () => { probed = true; return { proxy: null, dispatcher: null, label: "x" }; }, report() {} },
      config: { minUsableCredits: 1 },
    };

    const r = await reportBadKey(deps, a.ctx_key, "credits_exhausted");
    assert.equal(r.deleted, true);
    assert.equal(probed, false, "不得发起复查（复查会触发登录与人机验证）");
    assert.equal(s.getAccount(a.id), null, "账号应已从数据库删除");
  });

  test("记录余额为 600 也照删——该值可能是注册时的兜底假定", async () => {
    // `credits` falls back to CREDITS_PER_ACCOUNT when the post-registration
    // balance read fails, so a row can read 600 while the true balance is 0.
    // The 402 is the more reliable signal; a stale 600 must not veto deletion.
    const { reportBadKey } = await import("../src/pool/credits.mjs");
    const { s, a } = seeded();
    assert.equal(a.credits, 600);
    const deps = { store: s, proxies: { next: () => ({}), report() {} }, config: { minUsableCredits: 1 } };
    const r = await reportBadKey(deps, a.ctx_key, "402 credits_exhausted No credits remaining.");
    assert.equal(r.deleted, true);
    assert.equal(s.getAccount(a.id), null);
  });

  test("非 402 的失败仍走复查，不误删", async () => {
    const { reportBadKey } = await import("../src/pool/credits.mjs");
    const { s, a } = seeded();
    let probed = false;
    const deps = {
      store: s,
      proxies: { next: () => { probed = true; return { proxy: null, dispatcher: null, label: "x" }; }, report() {} },
      config: { minUsableCredits: 1 },
    };
    await reportBadKey(deps, a.ctx_key, "429 rate limited").catch(() => {});
    assert.ok(probed, "限流等暂时性错误必须复查而非删除");
    assert.ok(s.getAccount(a.id), "账号不应被删除");
  });
});

describe("无效账号清理", () => {
  test("只删 failed/pending，不碰 active/disabled/exhausted", () => {
    const s = new Store(":memory:");
    const mk = (email, status) => {
      const a = s.createAccount({ email, password: "p" });
      s.setStatus(a.id, status, "");
      return a;
    };
    mk("a@x.com", Status.ACTIVE);
    mk("d@x.com", Status.DISABLED);
    mk("e@x.com", Status.EXHAUSTED);
    mk("f1@x.com", Status.FAILED);
    mk("f2@x.com", Status.FAILED);
    mk("p@x.com", Status.PENDING);

    const removed = s.deleteByStatus(Status.FAILED) + s.deleteByStatus(Status.PENDING);
    assert.equal(removed, 3);
    assert.equal(s.listAccounts(Status.FAILED).length, 0);
    assert.equal(s.listAccounts(Status.PENDING).length, 0);
    // disabled must survive: many of those rows are healthy accounts
    // mislabelled by the upstream's per-account login limiter, which answers a
    // correct password with "401 Invalid email or password".
    assert.equal(s.listAccounts(Status.DISABLED).length, 1, "disabled 不得被清理");
    assert.equal(s.listAccounts(Status.ACTIVE).length, 1);
    assert.equal(s.listAccounts(Status.EXHAUSTED).length, 1);
  });
});

describe("失效账号删除与 cookie 优先", () => {
  test("relay 上报 401 直接删除账号", async () => {
    const { reportBadKey } = await import("../src/pool/credits.mjs");
    const { s, a } = seeded();
    const deps = { store: s, proxies: { next: () => ({}), report() {} }, config: { minUsableCredits: 1 } };
    const r = await reportBadKey(deps, a.ctx_key, "401 unauthorized");
    assert.equal(r.deleted, true);
    assert.equal(s.getAccount(a.id), null, "401 的账号应被删除而非仅标记停用");
  });

  test("cookie 可用时不发起登录（登录要消耗人机验证与登录配额）", async () => {
    const { refreshOne } = await import("../src/pool/credits.mjs");
    const { s, a } = seeded();
    s.updateAccount({ ...a, session_cookies: "session_token=abc", org_id: "org1" });

    let signIns = 0;
    const { ContextClient } = await import("../src/pool/contextai.mjs");
    const origIn = ContextClient.prototype.signIn;
    const origCr = ContextClient.prototype.checkCredits;
    ContextClient.prototype.signIn = function (...x) { signIns++; return origIn.apply(this, x); };
    ContextClient.prototype.checkCredits = async () => 450;
    try {
      const deps = {
        store: s,
        proxies: { next: () => ({ proxy: null, dispatcher: null, label: "d" }), report() {} },
        config: { minUsableCredits: 1 },
      };
      const r = await refreshOne(deps, s.getAccount(a.id));
      assert.equal(r.credits, 450);
      assert.equal(signIns, 0, "cookie 有效时不得登录");
    } finally {
      ContextClient.prototype.signIn = origIn;
      ContextClient.prototype.checkCredits = origCr;
    }
  });

  test("403 登录限流视为暂时性失败，不回落登录、不删账号", async () => {
    // The limiter answers "Too many attempts"; signing in there is guaranteed
    // to fail, burns a captcha solve, and pushes the account further into the
    // limit. Worse, the resulting 401 would read as a dead account.
    const { refreshOne } = await import("../src/pool/credits.mjs");
    const { s, a } = seeded();
    s.updateAccount({ ...a, session_cookies: "session_token=abc", org_id: "org1" });

    let signIns = 0;
    const { ContextClient, ApiError } = await import("../src/pool/contextai.mjs");
    const origIn = ContextClient.prototype.signIn;
    const origCr = ContextClient.prototype.checkCredits;
    ContextClient.prototype.signIn = function (...x) { signIns++; return origIn.apply(this, x); };
    ContextClient.prototype.checkCredits = async () => {
      throw new ApiError("credits", 403, '{"message":"Too many attempts. Please try again later."}');
    };
    try {
      const deps = {
        store: s,
        proxies: { next: () => ({ proxy: null, dispatcher: null, label: "d" }), report() {} },
        config: { minUsableCredits: 1 },
      };
      const r = await refreshOne(deps, s.getAccount(a.id));
      assert.equal(r.outcome, "transient", "限流应判为暂时性失败");
      assert.equal(signIns, 0, "限流时不得回落登录");
      assert.ok(s.getAccount(a.id), "限流不得删除账号");
    } finally {
      ContextClient.prototype.signIn = origIn;
      ContextClient.prototype.checkCredits = origCr;
    }
  });
});

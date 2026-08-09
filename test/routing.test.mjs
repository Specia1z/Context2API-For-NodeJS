/**
 * Key-routing invariants.
 *
 * These cover the failure that took the relay quiet for hours on 2026-08-09:
 * an account-level 402 from the upstream, ~50 minutes of failing requests, and
 * then — with the upstream healthy again and 60+ funded accounts in the pool —
 * no request ever succeeded again. Nothing crashed and every background job
 * kept logging normally, which is what made it hard to see.
 *
 * The mechanism was the local credit estimate. It could only ever decrease, so
 * once it reached zero on every key the credit-aware router treated the whole
 * pool as drained and never recovered.
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  rebuildGateways, setKeyCredits, creditsOf, recordUsage, availableCount,
  markKeyCooldown, runWithFailover, streamWithFailover, resetCreditEstimates,
  refreshKeysFromPool, setKeyBackend, nextEntry,
} from "../src/gateway.mjs";

const KEYS = Array.from({ length: 3 }, (_, i) => `ctx_t${i}_${"x".repeat(20)}`);

/** Enough traffic to drive any starting estimate to zero. */
const HEAVY = { prompt: 700_000, completion: 2_000, total: 702_000, cacheRead: 690_000, cacheWrite: 1_000 };

function poolReporting(credits) {
  return {
    describe: () => "test",
    fetchKeys: async () => KEYS.map((k) => ({ key: k, credits })),
    reportBadKey: () => {},
    pushUsage: async () => {},
  };
}

beforeEach(() => {
  resetCreditEstimates();
  rebuildGateways(KEYS);
  setKeyBackend(null);
});

describe("credit estimates", () => {
  /**
   * Regression: the reconciliation rule was `min(local, pool)`, which made the
   * estimate a one-way ratchet — recordUsage subtracted, and the pool refresh
   * could only subtract further. A pool reporting healthy balances could never
   * lift a key back out of zero.
   */
  test("a pool refresh can lift an estimate that has bottomed out", async () => {
    for (const k of KEYS) setKeyCredits(k, 600);
    for (let i = 0; i < 12; i++) for (const k of KEYS) recordUsage(k, HEAVY, "anthropic/claude-opus-5");
    assert.ok(
      KEYS.every((k) => (creditsOf(k) ?? 0) <= 0),
      "前置条件不成立：估算未被扣到 0",
    );

    setKeyBackend(poolReporting(600));
    await refreshKeysFromPool();

    for (const k of KEYS) {
      assert.equal(creditsOf(k), 600, "号池上报的权威余额未能恢复本地估算");
    }
  });

  /** The guard against a lagging refresh must still hold. */
  test("a slightly stale refresh does not un-spend recent usage", async () => {
    for (const k of KEYS) setKeyCredits(k, 500);
    setKeyBackend(poolReporting(520)); // within the drift band
    await refreshKeysFromPool();
    for (const k of KEYS) {
      assert.equal(creditsOf(k), 500, "小幅偏高的号池值不应覆盖本地估算");
    }
  });

  test("recovery clears estimates so the next refresh reseeds them", () => {
    for (const k of KEYS) setKeyCredits(k, 42);
    assert.equal(resetCreditEstimates(), KEYS.length);
    for (const k of KEYS) assert.equal(creditsOf(k), undefined);
  });
});

describe("all keys cooling", () => {
  /**
   * Regression: `attempts = max(1, min(availableCount(), MAX))` forced one
   * attempt even at zero available, and nextEntry falls through to "return the
   * next in line anyway" — so every request spent a full upstream round-trip
   * on a key already known to be unusable.
   */
  test("fails immediately instead of probing a known-dead key", async () => {
    for (const k of KEYS) markKeyCooldown(k, "credits_exhausted");
    assert.equal(availableCount(), 0);

    let called = false;
    await assert.rejects(
      () => runWithFailover(async () => { called = true; return "unreachable"; }, null),
      (e) => e.code === "all_keys_cooling" && e.status === 503,
    );
    assert.equal(called, false, "仍然向冷却中的 key 发起了请求");
  });

  test("the streaming path fails the same way", async () => {
    for (const k of KEYS) markKeyCooldown(k, "credits_exhausted");
    let called = false;
    await assert.rejects(
      () => streamWithFailover({ headersSent: false }, async () => { called = true; }, null),
      (e) => e.code === "all_keys_cooling",
    );
    assert.equal(called, false);
  });

  /** With no keys configured at all the guard must not swallow the real error. */
  test("an empty pool still reports the underlying problem", async () => {
    rebuildGateways([]);
    await assert.rejects(
      () => runWithFailover(async () => "x", null),
      (e) => /no upstream API keys/i.test(e.message),
    );
  });

  test("one healthy key is still routed to", async () => {
    markKeyCooldown(KEYS[0], "credits_exhausted");
    markKeyCooldown(KEYS[1], "credits_exhausted");
    assert.equal(availableCount(), 1);
    const served = await runWithFailover(async ({ key }) => key, null);
    assert.equal(served, KEYS[2]);
    assert.equal(nextEntry(null).key, KEYS[2]);
  });
});

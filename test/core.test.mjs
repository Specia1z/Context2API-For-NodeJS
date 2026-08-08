/**
 * Core primitive tests — offline, deterministic, fast.
 *
 * These guard the load-bearing invariants. A silent regression here doesn't
 * throw; it just stops limiting concurrency or starts serving errors instead of
 * stale data, which surfaces as a production incident rather than a test
 * failure.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Semaphore, mapLimit, retry, sleep, CircuitBreaker } from "../src/core/concurrency.mjs";
import { Snapshot, SnapshotSet } from "../src/core/snapshot.mjs";

describe("Semaphore", () => {
  /**
   * Regression: `#drain` used to wake waiters and let each one increment
   * `active` itself. That happens a microtask later, so the drain loop still
   * saw the old count and released the ENTIRE queue — limit 3 admitted 19.
   * The limit silently stopped existing.
   */
  for (const limit of [1, 3, 8]) {
    test(`never exceeds limit=${limit} under load`, async () => {
      let peak = 0, cur = 0;
      const sem = new Semaphore(limit);
      await Promise.all(
        Array.from({ length: 50 }, () =>
          sem.run(async () => {
            cur++;
            peak = Math.max(peak, cur);
            await sleep(2);
            cur--;
          }),
        ),
      );
      assert.ok(peak <= limit, `peak concurrency ${peak} exceeded limit ${limit}`);
    });
  }

  test("runs every queued task exactly once", async () => {
    let done = 0;
    const sem = new Semaphore(4);
    await Promise.all(Array.from({ length: 200 }, () => sem.run(async () => {
      await sleep(1);
      done++;
    })));
    assert.equal(done, 200, "queued work was dropped");
  });

  test("releases the slot when a task throws", async () => {
    const sem = new Semaphore(2);
    await Promise.allSettled(
      Array.from({ length: 10 }, () => sem.run(async () => { throw new Error("x"); })),
    );
    assert.equal(sem.stats().active, 0, "leaked a slot on the error path");
  });

  test("grows the limit at runtime and releases waiters", async () => {
    const sem = new Semaphore(1);
    let started = 0;
    const tasks = Array.from({ length: 4 }, () =>
      sem.run(async () => { started++; await sleep(20); }),
    );
    sem.setLimit(4);
    await sleep(5);
    assert.ok(started > 1, "raising the limit should admit queued waiters");
    await Promise.all(tasks);
  });
});

describe("mapLimit", () => {
  test("preserves input order regardless of completion order", async () => {
    const out = await mapLimit([30, 10, 20], 3, async (ms) => {
      await sleep(ms);
      return ms;
    });
    assert.deepEqual(out.map((r) => r.value), [30, 10, 20]);
  });

  test("isolates failures instead of abandoning in-flight work", async () => {
    const out = await mapLimit([1, 2, 3], 2, async (x) => {
      if (x === 2) throw new Error("boom");
      return x;
    });
    assert.equal(out[0].ok, true);
    assert.equal(out[1].ok, false);
    assert.equal(out[2].ok, true, "a sibling failure must not cancel other items");
  });

  test("respects the concurrency bound", async () => {
    let peak = 0, cur = 0;
    await mapLimit(Array.from({ length: 30 }), 5, async () => {
      cur++; peak = Math.max(peak, cur);
      await sleep(2);
      cur--;
    });
    assert.ok(peak <= 5, `peak ${peak} exceeded 5`);
  });
});

describe("retry", () => {
  test("retries until success", async () => {
    let n = 0;
    const v = await retry(async () => {
      if (++n < 3) throw new Error("flaky");
      return "ok";
    }, { retries: 5, baseMs: 1 });
    assert.equal(v, "ok");
    assert.equal(n, 3);
  });

  test("gives up after the configured attempts", async () => {
    let n = 0;
    await assert.rejects(
      () => retry(async () => { n++; throw new Error("always"); }, { retries: 2, baseMs: 1 }),
      /always/,
    );
    assert.equal(n, 3, "should be initial attempt + 2 retries");
  });

  test("honours shouldRetry for non-retryable errors", async () => {
    let n = 0;
    await assert.rejects(
      () => retry(async () => { n++; throw new Error("fatal"); },
        { retries: 5, baseMs: 1, shouldRetry: () => false }),
      /fatal/,
    );
    assert.equal(n, 1, "must not retry when shouldRetry says no");
  });

  test("aborts promptly", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(
      () => retry(async () => { throw new Error("x"); },
        { retries: 50, baseMs: 200, maxMs: 200, signal: ac.signal }),
      /aborted/,
    );
  });
});

describe("CircuitBreaker", () => {
  test("opens after the threshold and fails fast", async () => {
    const cb = new CircuitBreaker("t", { threshold: 2, resetMs: 10_000 });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(() => cb.run(async () => { throw new Error("down"); }));
    }
    assert.equal(cb.state, "open");
    // Fails immediately with a distinct code, without invoking the callee.
    let called = false;
    await assert.rejects(
      () => cb.run(async () => { called = true; }),
      (e) => e.code === "CIRCUIT_OPEN",
    );
    assert.equal(called, false, "open breaker must not call through");
  });

  test("half-opens after resetMs and closes on a successful probe", async () => {
    const cb = new CircuitBreaker("t", { threshold: 1, resetMs: 50 });
    await assert.rejects(() => cb.run(async () => { throw new Error("down"); }));
    assert.equal(cb.state, "open");
    await sleep(60);
    assert.equal(await cb.run(async () => "recovered"), "recovered");
    assert.equal(cb.state, "closed");
  });

  test("admits only one probe while half-open", async () => {
    const cb = new CircuitBreaker("t", { threshold: 1, resetMs: 30 });
    await assert.rejects(() => cb.run(async () => { throw new Error("down"); }));
    await sleep(40);
    // First call takes the trial slot; concurrent ones must fail fast so a
    // recovering dependency isn't hit with the whole backlog at once.
    const slow = cb.run(async () => { await sleep(30); return "ok"; });
    await assert.rejects(() => cb.run(async () => "second"), (e) => e.code === "CIRCUIT_OPEN");
    assert.equal(await slow, "ok");
  });
});

describe("Snapshot", () => {
  test("serves cached values within the TTL", () => {
    let calls = 0;
    const s = new Snapshot("t", () => ++calls, { ttlMs: 10_000 });
    assert.equal(s.get(), 1);
    assert.equal(s.get(), 1);
    assert.equal(calls, 1, "should not reload inside the TTL");
  });

  test("reloads after invalidate", () => {
    let calls = 0;
    const s = new Snapshot("t", () => ++calls, { ttlMs: 10_000 });
    s.get();
    s.invalidate();
    assert.equal(s.get(), 2, "invalidate must force a reload");
  });

  /**
   * A transient DB error must not become a request error while we still hold a
   * usable answer — key lookup failing would take the relay down, whereas
   * slightly stale credits would not.
   */
  test("serves stale data when the loader throws", () => {
    let boom = false, n = 0;
    const s = new Snapshot("t", () => {
      if (boom) throw new Error("db down");
      return ++n;
    }, { ttlMs: 0 });
    assert.equal(s.get(), 1);
    boom = true;
    assert.equal(s.get(), 1, "should keep serving the last good value");
  });

  test("propagates the error when there is nothing cached yet", () => {
    const s = new Snapshot("t", () => { throw new Error("db down"); });
    assert.throws(() => s.get(), /db down/);
  });

  test("SnapshotSet invalidates as a group", () => {
    const set = new SnapshotSet();
    let a = 0, b = 0;
    set.define("a", () => ++a, { ttlMs: 10_000 });
    set.define("b", () => ++b, { ttlMs: 10_000 });
    set.get("a").get();
    set.get("b").get();
    set.invalidate();
    assert.equal(set.get("a").get(), 2);
    assert.equal(set.get("b").get(), 2);
  });
});

/**
 * PoW solver tests — offline, no network.
 *
 * PoW is an OPTIONAL fallback: upstream only demands it via HTTP 423, and as
 * measured (2026-08) it never does for a normal signup. These tests therefore
 * focus on the two properties that matter when it *is* needed:
 *   1. correctness (the solution really satisfies the difficulty), and
 *   2. that solving never blocks the main thread.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  solve, parseChallenge, encodeSolution, shutdown, isActive, makeHeaders,
} from "../src/pool/pow.mjs";

/** Independent verifier — deliberately not the worker's implementation. */
function verify(nonce, counter, bits) {
  const hex = createHash("sha256").update(`${nonce}:${counter}`).digest("hex");
  const binary = BigInt("0x" + hex).toString(2).padStart(256, "0");
  return binary.slice(0, bits) === "0".repeat(bits);
}

after(async () => {
  await shutdown();
});

describe("pow", () => {
  test("stays lazy until a challenge actually arrives", () => {
    // A deployment that never sees a 423 must never spawn a solver thread.
    assert.equal(isActive(), false);
  });

  test("solutions satisfy the required leading zero bits", async () => {
    for (const difficulty of [4, 8, 12, 16]) {
      const s = await solve({ nonce: "testnonce", difficulty });
      assert.equal(s.nonce, "testnonce");
      assert.ok(
        verify("testnonce", s.counter, difficulty),
        `bits=${difficulty} counter=${s.counter} failed independent verification`,
      );
    }
  });

  test("spawns a worker only after first use", () => {
    assert.equal(isActive(), true, "previous test should have spawned one");
  });

  /**
   * The reason this module exists. A 20-bit solve is ~0.8s of tight hashing;
   * on the main thread that stalls every in-flight HTTP request, so an
   * anti-bot fallback would take the whole relay down with it.
   */
  test("does not block the event loop", async () => {
    let maxLagMs = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      maxLagMs = Math.max(maxLagMs, now - last - 10);
      last = now;
    }, 10);
    try {
      await solve({ nonce: "blocktest", difficulty: 20 });
    } finally {
      clearInterval(timer);
    }
    assert.ok(maxLagMs < 250, `event loop stalled ${maxLagMs}ms — solver is not off-thread`);
  });

  test("queues past the worker cap without dropping work", async () => {
    const n = 6;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) => solve({ nonce: `c${i}`, difficulty: 12 })),
    );
    assert.equal(results.length, n);
    results.forEach((r, i) => {
      assert.ok(verify(`c${i}`, r.counter, 12), `solution ${i} invalid`);
    });
  });

  test("gives up instead of grinding forever", async () => {
    await assert.rejects(
      () => solve({ nonce: "impossible", difficulty: 32 }, { maxAttempts: 500 }),
      /超出尝试上限/,
    );
  });

  test("abort cancels an in-flight solve", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(
      () => solve({ nonce: "x", difficulty: 28 }, { signal: ac.signal }),
      /已取消/,
    );
  });

  test("rejects an invalid challenge", async () => {
    await assert.rejects(() => solve({ difficulty: 8 }), /无效挑战/);
  });

  test("parseChallenge decodes base64 JSON and rejects junk", () => {
    const enc = Buffer.from(JSON.stringify({ nonce: "n1", difficulty: 4 })).toString("base64");
    assert.deepEqual(parseChallenge(enc), { nonce: "n1", difficulty: 4 });
    for (const bad of [null, "", "!!!not-base64!!!", Buffer.from("{}").toString("base64")]) {
      assert.equal(parseChallenge(bad), null, `should reject: ${bad}`);
    }
  });

  test("encodeSolution round-trips", () => {
    const sol = { nonce: "n1", counter: 7 };
    const decoded = JSON.parse(Buffer.from(encodeSolution(sol), "base64").toString("utf8"));
    assert.deepEqual(decoded, sol);
  });

  test("makeHeaders produces fresh ids per call", () => {
    const a = makeHeaders();
    const b = makeHeaders();
    assert.match(a["x-visitor-id"], /^[0-9a-f]{20}$/);
    assert.match(a["x-request-id"], /^[0-9a-f-]{36}$/);
    assert.notEqual(a["x-request-id"], b["x-request-id"], "request id must not repeat");
  });
});

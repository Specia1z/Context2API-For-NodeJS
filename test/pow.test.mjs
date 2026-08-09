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

  test("makeHeaders 不再自造身份头，避免与设备指纹冲突", () => {
    // It used to mint its own x-visitor-id / x-request-id. Those collided with
    // the device fingerprint set in contextai.mjs — HTTP permits repeated
    // headers, so both were merged and the wire carried
    // `x-visitor-id: 51270871…, 72c9c4d0…`. A comma-joined pair of
    // fingerprints is something no browser sends, which made the request more
    // conspicuous than either value alone. The device is now the sole source.
    const h = makeHeaders();
    assert.equal(h["x-visitor-id"], undefined, "不得自造 visitor id");
    assert.equal(h["x-request-id"], undefined, "不得自造 request id");
    assert.deepEqual(Object.keys(h), [], "PoW 不应附加任何身份头");
  });

  test("请求中 x-visitor-id 只出现一次且等于设备指纹", async () => {
    const http = await import("node:http");
    const { ContextClient } = await import("../src/pool/contextai.mjs");
    const seen = [];
    const srv = http.createServer((q, s) => {
      seen.push(q.headers);
      s.writeHead(200, { "Content-Type": "application/json" });
      s.end("{}");
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const c = new ContextClient({
        baseUrl: `http://127.0.0.1:${srv.address().port}`, powEnabled: false,
      });
      await c.signUp("a@b.com", "pw", "n").catch(() => {});
      const vid = seen[0]["x-visitor-id"];
      assert.ok(!String(vid).includes(","), `出现重复的 visitor id: ${vid}`);
      assert.equal(vid, c.device.visitorId);
      // Only sent after a successful sentinel identify, which this deployment
      // never performs — measured against a real browser.
      assert.equal(seen[0]["x-request-id"], undefined);
      // undici defaults to "gzip, deflate"; Chrome always offers br and zstd.
      assert.equal(seen[0]["accept-encoding"], "gzip, deflate, br, zstd");
    } finally {
      srv.close();
    }
  });
});

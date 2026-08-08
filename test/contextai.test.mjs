/**
 * context.ai client tests — fully offline against a mock upstream.
 *
 * The client is constructed with an injectable `baseUrl` specifically so these
 * can run without network, credits, or a real account. Every failure class the
 * registrar depends on is exercised here.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { ContextClient, ApiError, isAccountDead, isTransient } from "../src/pool/contextai.mjs";
import { shutdown as powShutdown } from "../src/pool/pow.mjs";

let srv;
let baseUrl;
/** Per-test server behaviour; each test installs its own handler. */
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

after(async () => {
  srv?.close();
  await powShutdown();
});

const client = (opts = {}) => new ContextClient({ baseUrl, ...opts });

describe("error classification", () => {
  /**
   * The registrar branches on these: "dead" retires an account permanently,
   * "transient" retries it. Getting the split wrong either discards working
   * accounts or retries hopeless ones forever.
   */
  test("401/403 mean the account is dead", () => {
    assert.equal(isAccountDead(new ApiError("s", 401, "")), true);
    assert.equal(isAccountDead(new ApiError("s", 403, "")), true);
  });

  test("bad-credential 400s are dead, generic 400s are not", () => {
    assert.equal(isAccountDead(new ApiError("s", 400, "INVALID_USERNAME_OR_PASSWORD")), true);
    assert.equal(isAccountDead(new ApiError("s", 400, "EMAIL_NOT_VERIFIED")), true);
    assert.equal(isAccountDead(new ApiError("s", 400, "malformed payload")), false);
  });

  test("429 and 5xx are transient, not dead", () => {
    for (const status of [429, 500, 502, 503]) {
      assert.equal(isAccountDead(new ApiError("s", status, "")), false, `${status} should not be dead`);
      assert.equal(isTransient(new ApiError("s", status, "")), true, `${status} should be transient`);
    }
  });

  test("network errors count as transient", () => {
    assert.equal(isTransient(new Error("ECONNRESET")), true);
  });
});

describe("signup flow", () => {
  test("completes every step and unwraps the RPC envelope", async () => {
    handler = (req, res) => {
      if (req.url.includes("sign-up")) return res.json(200, { user: { id: "u1" } });
      if (req.url.includes("sign-in")) return res.json(200, { token: "t" }, { "Set-Cookie": "session=abc; Path=/" });
      if (req.url.includes("autoBootstrap")) return res.json(200, { json: { orgId: "o1", workspaceId: "w1", agentId: "a1" } });
      if (req.url.includes("apiKey/create")) return res.json(200, { json: { key: "ctx_k" } });
      if (req.url.includes("checkAccess")) return res.json(200, { json: { balance: 600 } });
      res.json(404, {});
    };
    const c = client();
    assert.deepEqual(await c.signUp("a@b.c", "pw", "n"), { id: "u1" });
    assert.equal((await c.signIn("a@b.c", "pw")).token, "t");
    assert.match(c.sessionCookies(), /session=abc/, "must capture the session cookie");
    assert.deepEqual(await c.bootstrap(), { orgId: "o1", workspaceId: "w1", agentId: "a1" });
    assert.equal((await c.createApiKey("a1", "n")).key, "ctx_k");
    assert.equal(await c.checkCredits("o1"), 600);
  });

  test("retries through rate limiting", async () => {
    let hits = 0;
    handler = (req, res) => {
      if (++hits < 3) return res.json(429, { error: "rate limited" });
      res.json(200, { user: { id: "ok" } });
    };
    const c = client({ maxRateLimitRetries: 5, backoffBaseMs: 10, backoffMaxMs: 50 });
    assert.deepEqual(await c.signUp("a@b.c", "pw", "n"), { id: "ok" });
    assert.equal(hits, 3);
  });

  test("does not retry a non-retryable 400", async () => {
    let hits = 0;
    handler = (req, res) => {
      hits++;
      res.json(400, { message: "bad payload" });
    };
    await assert.rejects(() => client().signUp("a@b.c", "pw", "n"), /HTTP 400/);
    assert.equal(hits, 1, "a 400 will never succeed — retrying just wastes time");
  });

  test("surfaces a missing agentId instead of returning a broken account", async () => {
    handler = (req, res) => res.json(200, { json: { orgId: "o1" } });
    await assert.rejects(() => client().bootstrap(), /未返回 agentId/);
  });

  test("surfaces a missing key", async () => {
    handler = (req, res) => res.json(200, { json: {} });
    await assert.rejects(() => client().createApiKey("a1", "n"), /未返回 key/);
  });

  test("rejects a non-numeric credit balance", async () => {
    handler = (req, res) => res.json(200, { json: { balance: "n/a" } });
    await assert.rejects(() => client().checkCredits("o1"), /余额字段无效/);
  });

  test("sends the mandatory Origin header", async () => {
    // Upstream 403s without it — a regression here breaks every registration.
    let origin = null;
    handler = (req, res) => {
      origin = req.headers.origin;
      res.json(200, { user: {} });
    };
    await client().signUp("a@b.c", "pw", "n");
    assert.equal(origin, baseUrl);
  });
});

describe("PoW fallback", () => {
  /**
   * Upstream does not currently issue challenges (measured 2026-08), so this
   * path is dormant. It is still tested end-to-end — including verifying the
   * solution server-side — because when it does fire, it fires in production
   * with no warning.
   */
  test("solves a challenge and retries with a valid solution", async () => {
    const challenge = { nonce: "srv-nonce", difficulty: 12 };
    let issued = 0;
    let solutionValid = false;
    handler = (req, res) => {
      const sol = req.headers["x-pow-solution"];
      if (!sol) {
        issued++;
        return res.json(423, { e: "pow required" }, {
          "X-PoW-Challenge": Buffer.from(JSON.stringify(challenge)).toString("base64"),
        });
      }
      const { nonce, counter } = JSON.parse(Buffer.from(sol, "base64").toString());
      const digest = createHash("sha256").update(`${nonce}:${counter}`).digest();
      let ok = true, need = challenge.difficulty;
      for (let i = 0; need > 0; i++) {
        const take = Math.min(8, need);
        if (digest[i] >> (8 - take)) { ok = false; break; }
        need -= take;
      }
      solutionValid = ok;
      res.json(ok ? 200 : 403, ok ? { user: { id: "u-pow" } } : { e: "bad pow" });
    };
    const out = await client().signUp("a@b.c", "pw", "n");
    assert.deepEqual(out, { id: "u-pow" });
    assert.equal(issued, 1);
    assert.ok(solutionValid, "server-side verification of our solution failed");
  });

  test("fails fast when PoW is disabled", async () => {
    handler = (req, res) => res.json(423, { e: "pow" }, {
      "X-PoW-Challenge": Buffer.from(JSON.stringify({ nonce: "n", difficulty: 8 })).toString("base64"),
    });
    await assert.rejects(
      () => client({ powEnabled: false }).signUp("a@b.c", "pw", "n"),
      /PoW 已禁用/,
    );
  });

  test("gives up on an unsolvable challenge instead of hanging", async () => {
    handler = (req, res) => res.json(423, { e: "pow" }, { "X-PoW-Challenge": "not-valid-base64-json" });
    await assert.rejects(() => client().signUp("a@b.c", "pw", "n"), /HTTP 423/);
  });
});

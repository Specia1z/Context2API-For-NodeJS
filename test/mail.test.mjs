/**
 * Mail provider tests — offline, against a mock of each backend's API.
 *
 * temporam.com is a public service with no credentials, so it is tempting to
 * test it live. These use a mock instead: a live test would depend on someone
 * else's uptime and could not exercise the failure paths (expired message,
 * truncated summary, in-envelope error) that matter most.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createMailProvider, TemporamProvider, CFMailProvider, extractOtp, randomLocalPart,
} from "../src/pool/mail.mjs";

let srv, baseUrl;
let handler = () => {};

before(async () => {
  srv = createServer((req, res) => {
    res.json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    handler(req, res);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${srv.address().port}`;
});

after(() => srv?.close());

/** Standard temporam response envelope. */
const ok = (data, meta) => ({ code: 200, error: false, data, ...(meta ? { meta } : {}) });

describe("otp extraction", () => {
  test("prefers a code next to verification wording", () => {
    // A bare 6-digit run is the last resort — order ids and years would
    // otherwise beat the real code.
    assert.equal(extractOtp("Order 555000 placed. Your code: 111222"), "111222");
    assert.equal(extractOtp("Your verification code is 123456"), "123456");
    assert.equal(extractOtp("987654 is your code"), "987654");
    assert.equal(extractOtp("<strong>654321</strong>"), "654321");
    assert.equal(extractOtp("nothing here"), null);
  });
});

describe("provider factory", () => {
  test("temporam needs no credentials at all", () => {
    const p = createMailProvider({ provider: "temporam", baseUrl: "", domain: "" });
    assert.ok(p instanceof TemporamProvider);
    assert.match(p.describe(), /temporam/);
  });

  test("credentialled providers still fail fast when misconfigured", () => {
    assert.throws(() => createMailProvider({ provider: "cfmail", baseUrl: "" }), /MAIL_BASE_URL/);
    assert.throws(() => createMailProvider({ provider: "cfmail", baseUrl: "http://x" }), /MAIL_ADMIN_AUTH/);
    assert.throws(() => createMailProvider({ provider: "vmail", baseUrl: "http://x" }), /MAIL_API_KEY/);
  });

  test("strips a leading @ from the domain", () => {
    const p = createMailProvider({ provider: "temporam", domain: "@example.com" });
    assert.match(p.describe(), /@example\.com/);
    assert.doesNotMatch(p.describe(), /@@/);
  });
});

describe("temporam", () => {
  const provider = (domain = "") => new TemporamProvider({ baseUrl, domain });

  /**
   * The service has no create endpoint: the frontend invents an address and the
   * server materialises it on first delivery.
   */
  test("creates a mailbox with NO network call", async () => {
    let called = false;
    handler = (req, res) => {
      called = true;
      res.json(200, ok([{ domain: "x.com" }]));
    };
    const box = await provider("fixed.com").createMailbox();
    assert.match(box.address, /^[a-z0-9]{1,8}@fixed\.com$/);
    assert.equal(called, false, "a pinned domain must not require any request");
  });

  test("picks a random domain when none is pinned", async () => {
    handler = (req, res) => res.json(200, ok([{ domain: "a.com" }, { domain: "b.com" }]));
    const box = await provider().createMailbox();
    assert.match(box.address, /@(a|b)\.com$/);
  });

  test("caches the domain list", async () => {
    let hits = 0;
    handler = (req, res) => { hits++; res.json(200, ok([{ domain: "a.com" }])); };
    const p = provider();
    await p.listDomains();
    await p.listDomains();
    assert.equal(hits, 1, "domain list should be fetched once");
  });

  test("fails clearly when no domains are available", async () => {
    handler = (req, res) => res.json(200, ok([]));
    await assert.rejects(() => provider().createMailbox(), /未返回任何可用域名/);
  });

  /**
   * The list already carries `summary` and the OTP is usually inside it.
   * Fetching bodies unconditionally would cost one request per message for a
   * code that was already in hand.
   */
  test("finds the OTP in the list summary without fetching bodies", async () => {
    let detailCalls = 0;
    handler = (req, res) => {
      if (req.url.startsWith("/api/emails/")) { detailCalls++; return res.json(200, ok({})); }
      res.json(200, ok([{ id: 1, subject: "Verify", summary: "Your code is 445566" }]));
    };
    assert.equal(await provider("d.com").pollOtp({ address: "a@d.com" }), "445566");
    assert.equal(detailCalls, 0, "should not have fetched any message body");
  });

  /** Summaries are truncated at ~200 chars, so the code can be cut off. */
  test("falls back to the full body when the summary is truncated", async () => {
    handler = (req, res) => {
      if (req.url.startsWith("/api/emails/")) {
        return res.json(200, ok({ subject: "Verify", content: "Your verification code is 778899" }));
      }
      res.json(200, ok([{ id: 7, subject: "Verify", summary: "x".repeat(200) }]));
    };
    assert.equal(await provider("d.com").pollOtp({ address: "a@d.com" }), "778899");
  });

  /** Retention is ~10 minutes; a 404 on detail is housekeeping, not a fault. */
  test("tolerates a message expiring mid-poll", async () => {
    handler = (req, res) => {
      if (req.url.startsWith("/api/emails/1")) {
        return res.json(404, { code: 404, error: true, message: "Email not found" });
      }
      if (req.url.startsWith("/api/emails/2")) return res.json(200, ok({ content: "code: 112233" }));
      res.json(200, ok([
        { id: 1, subject: "gone", summary: "y".repeat(200) },
        { id: 2, subject: "here", summary: "z".repeat(200) },
      ]));
    };
    assert.equal(await provider("d.com").pollOtp({ address: "a@d.com" }), "112233");
  });

  test("returns null for an empty inbox", async () => {
    handler = (req, res) => res.json(200, ok([], { total: 0, page: 1, limit: 50 }));
    assert.equal(await provider("d.com").pollOtp({ address: "a@d.com" }), null);
  });

  /** HTTP 200 with error:true is a real failure mode for this API. */
  test("surfaces an in-envelope error", async () => {
    handler = (req, res) => res.json(200, { code: 400, error: true, message: "bad request" });
    await assert.rejects(() => provider("d.com").pollOtp({ address: "a@d.com" }), /bad request/);
  });

  test("bounds detail fetches per poll", async () => {
    let detailCalls = 0;
    handler = (req, res) => {
      if (req.url.startsWith("/api/emails/")) {
        detailCalls++;
        return res.json(200, ok({ content: "no code" }));
      }
      // 20 messages, none with a code in the summary.
      res.json(200, ok(Array.from({ length: 20 }, (_, i) => ({
        id: i + 1, subject: "s", summary: "q".repeat(200),
      }))));
    };
    await provider("d.com").pollOtp({ address: "a@d.com" });
    assert.ok(detailCalls <= 5, `fetched ${detailCalls} bodies in one poll; cap is 5`);
  });

  test("sends the browser-like headers the endpoint expects", async () => {
    let seen = {};
    handler = (req, res) => { seen = req.headers; res.json(200, ok([])); };
    await provider("d.com").pollOtp({ address: "a@d.com" });
    assert.match(seen["user-agent"] ?? "", /Mozilla/);
    assert.match(seen.referer ?? "", /\/zh$/);
  });

  test("waitForOtp polls until a code appears", async () => {
    let polls = 0;
    handler = (req, res) => {
      polls++;
      res.json(200, ok(polls < 3 ? [] : [{ id: 1, subject: "Verify", summary: "code 246810" }]));
    };
    const otp = await provider("d.com").waitForOtp({ address: "a@d.com" }, { timeoutMs: 8000, intervalMs: 50 });
    assert.equal(otp, "246810");
    assert.ok(polls >= 3);
  });

  test("waitForOtp gives up at the deadline", async () => {
    handler = (req, res) => res.json(200, ok([]));
    await assert.rejects(
      () => provider("d.com").waitForOtp({ address: "a@d.com" }, { timeoutMs: 300, intervalMs: 50 }),
      /等待验证码超时/,
    );
  });
});

describe("helpers", () => {
  test("randomLocalPart honours the requested length", () => {
    assert.equal(randomLocalPart(8).length, 8);
    assert.match(randomLocalPart(8), /^[a-z0-9]{8}$/);
  });
});

describe("cfmail 随机子域名", () => {
  /** Captures the request body so the wire format can be asserted. */
  function stubProvider({ responseAddress } = {}) {
    const sent = [];
    const p = new CFMailProvider({
      baseUrl: "https://mail.example.com",
      adminAuth: "secret",
      domain: "pokemon.us.ci",
    });
    p._json = async (method, path, opts) => {
      sent.push({ method, path, body: opts?.body });
      return { jwt: "jwt-token", ...(responseAddress ? { address: responseAddress } : {}) };
    };
    return { p, sent };
  }

  test("必须显式发送 enableRandomSubdomain，domain 保持基础域名", async () => {
    // The API has no server-side "always randomise" switch: omit the field and
    // you silently get a plain name@domain address instead.
    const { p, sent } = stubProvider({ responseAddress: "test@ab12.pokemon.us.ci" });
    await p.createMailbox("test");
    assert.equal(sent[0].body.enableRandomSubdomain, true);
    assert.equal(sent[0].body.domain, "pokemon.us.ci", "domain 应为基础域名");
    assert.equal(sent[0].body.name, "test");
  });

  test("采用服务端返回的地址，而不是本地拼接", async () => {
    // With a random subdomain the real address is name@<random>.<domain>.
    // Composing it locally would have us poll the wrong mailbox — and register
    // an account against an inbox we cannot read.
    const { p } = stubProvider({ responseAddress: "test@ab12.pokemon.us.ci" });
    const box = await p.createMailbox("test");
    assert.equal(box.address, "test@ab12.pokemon.us.ci");
    assert.equal(box.id, "test@ab12.pokemon.us.ci");
  });

  test("服务端未返回地址时回退到基础域名", async () => {
    const { p } = stubProvider();
    const box = await p.createMailbox("test");
    assert.equal(box.address, "test@pokemon.us.ci");
  });

  test("可关闭随机子域名（部署不支持该特性时）", async () => {
    const sent = [];
    const p = new CFMailProvider({
      baseUrl: "https://mail.example.com", adminAuth: "s",
      domain: "pokemon.us.ci", randomSubdomain: false,
    });
    p._json = async (m, path, opts) => { sent.push(opts?.body); return { jwt: "t" }; };
    await p.createMailbox("test");
    assert.equal(sent[0].enableRandomSubdomain, false);
  });
});

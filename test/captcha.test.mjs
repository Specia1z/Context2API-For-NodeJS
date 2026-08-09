/**
 * Turnstile / CapSolver integration.
 *
 * Runs against a real local HTTP server rather than a fetch stub: the point of
 * these tests is that the RETRY works end to end (400 → solve → replay with the
 * header), and a stub that returns canned objects can't catch a header being
 * dropped on the second attempt.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ContextClient, ApiError } from "../src/pool/contextai.mjs";
import { clearSiteKeyCache } from "../src/pool/captcha.mjs";

/** Spin up a throwaway server; returns {url, close, requests}. */
async function serve(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ path: req.url, headers: req.headers, body });
      handler(req, res, body, requests);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
};

const MISSING = { message: "Missing CAPTCHA response", code: "MISSING_RESPONSE" };

test("captcha 未配置时给出可操作的错误，而不是裸 400", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => json(res, 400, MISSING));
  try {
    const c = new ContextClient({ baseUrl: up.url, powEnabled: false, captcha: null });
    await assert.rejects(
      () => c.signUp("a@b.com", "pw", "n"),
      (e) => {
        assert.ok(e instanceof ApiError);
        assert.match(e.message, /CAPSOLVER_API_KEY/);
        return true;
      },
    );
    // Must not have retried: with no solver a replay is guaranteed to fail.
    assert.equal(up.requests.length, 1);
  } finally {
    await up.close();
  }
});

test("MISSING_RESPONSE 触发求解并带 x-captcha-response 重放", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") {
      res.writeHead(200);
      return res.end(`window.cfg = {"VITE_TURNSTILE_SITE_KEY":"0xLIVEKEY"};`);
    }
    if (req.headers["x-captcha-response"] === "TOKEN-OK") {
      return json(res, 200, { user: { id: "u1" } });
    }
    json(res, 400, MISSING);
  });

  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xFALLBACK", timeoutMs: 30_000 },
    });
    const user = await withStubbedSolve(mod, (opts) => {
      // The LIVE key from runtime-config must win over the configured
      // fallback, otherwise an upstream key rotation breaks every signup.
      assert.equal(opts.websiteKey, "0xLIVEKEY");
      assert.equal(opts.apiKey, "k");
      assert.match(opts.websiteURL, /^http:\/\/127\.0\.0\.1:\d+\/sign-up$/);
      return "TOKEN-OK";
    }, () => c.signUp("a@b.com", "pw", "n"));

    assert.equal(user.id, "u1");
    const posts = up.requests.filter((r) => r.path !== "/runtime-config.js");
    assert.equal(posts.length, 2, "应当只重放一次");
    assert.equal(posts[0].headers["x-captcha-response"], undefined);
    assert.equal(posts[1].headers["x-captcha-response"], "TOKEN-OK");
  } finally {
    await up.close();
  }
});

test("令牌被拒绝时不会无限重放", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(404); return res.end(); }
    json(res, 400, MISSING); // never accepts the token
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xK", timeoutMs: 5_000 },
    });
    await assert.rejects(
      () => withStubbedSolve(mod, () => "TOK", () => c.signUp("a@b.com", "pw", "n")),
      /人机验证未通过/,
    );
    const posts = up.requests.filter((r) => r.path !== "/runtime-config.js");
    // maxCaptcha = 2: the initial request, then one solve+replay per allowed
    // attempt. The spare attempt exists for a token that expired during a 429
    // backoff; it must still terminate rather than loop.
    assert.equal(posts.length, 3, "原始 + 两次求解重放，然后放弃");
  } finally {
    await up.close();
  }
});

test("runtime-config 不可用时退回配置的 site key", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(500); return res.end(); }
    if (req.headers["x-captcha-response"]) return json(res, 200, { user: { id: "u2" } });
    json(res, 400, MISSING);
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xFALLBACK", timeoutMs: 5_000 },
    });
    let seen = null;
    const u = await withStubbedSolve(mod, (o) => { seen = o.websiteKey; return "T"; },
      () => c.signUp("a@b.com", "pw", "n"));
    assert.equal(u.id, "u2");
    assert.equal(seen, "0xFALLBACK");
  } finally {
    await up.close();
  }
});

test("sign-in 同样受 captcha 保护（上游实测两个端点都拦）", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(404); return res.end(); }
    if (req.headers["x-captcha-response"]) return json(res, 200, { token: "sess" });
    json(res, 400, MISSING);
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xK", timeoutMs: 5_000 },
    });
    const r = await withStubbedSolve(mod, () => "T", () => c.signIn("a@b.com", "pw"));
    assert.equal(r.token, "sess");
  } finally {
    await up.close();
  }
});

test("非 captcha 的 400 不会触发求解（不浪费余额）", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => json(res, 400, { code: "USER_ALREADY_EXISTS" }));
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xK", timeoutMs: 5_000 },
    });
    let solved = 0;
    await assert.rejects(
      () => withStubbedSolve(mod, () => { solved++; return "T"; },
        () => c.signUp("a@b.com", "pw", "n")),
      /USER_ALREADY_EXISTS/,
    );
    assert.equal(solved, 0);
    assert.equal(up.requests.length, 1);
  } finally {
    await up.close();
  }
});

test("solveTurnstile 轮询直到 ready 并返回 token", async () => {
  // Exercises the CapSolver HTTP contract itself against a fake endpoint.
  const { solveTurnstileAgainst } = await import("../src/pool/captcha.mjs");
  let polls = 0;
  let createBody = null;
  const solver = await serve((req, res, body) => {
    if (req.url === "/createTask") {
      createBody = JSON.parse(body);
      return json(res, 200, { errorId: 0, status: "idle", taskId: "T" });
    }
    polls++;
    if (polls < 2) return json(res, 200, { errorId: 0, status: "processing" });
    json(res, 200, { errorId: 0, status: "ready", solution: { token: "TT" } });
  });
  try {
    const tok = await solveTurnstileAgainst(solver.url, {
      apiKey: "k", websiteURL: "https://x", websiteKey: "0xK",
      firstPollDelayMs: 10, pollIntervalMs: 10,
    });
    assert.equal(tok, "TT");
    assert.ok(polls >= 2, "processing 时必须继续轮询");
    assert.equal(createBody.clientKey, "k");
    assert.equal(createBody.task.type, "AntiTurnstileTaskProxyLess");
    assert.equal(createBody.task.websiteKey, "0xK");
  } finally {
    await solver.close();
  }
});

test("CapSolver 返回 errorId 时抛出带错误码的异常", async () => {
  const { solveTurnstileAgainst, CaptchaError } = await import("../src/pool/captcha.mjs");
  const solver = await serve((req, res) =>
    json(res, 200, { errorId: 1, errorCode: "ERROR_KEY_DENIED_ACCESS", errorDescription: "bad key" }));
  try {
    await assert.rejects(
      () => solveTurnstileAgainst(solver.url, { apiKey: "bad", websiteURL: "https://x", websiteKey: "0xK" }),
      (e) => {
        assert.ok(e instanceof CaptchaError);
        assert.equal(e.code, "ERROR_KEY_DENIED_ACCESS");
        return true;
      },
    );
  } finally {
    await solver.close();
  }
});

test("求解超时不会永久挂起", async () => {
  const { solveTurnstileAgainst } = await import("../src/pool/captcha.mjs");
  const solver = await serve((req, res) => {
    if (req.url === "/createTask") return json(res, 200, { errorId: 0, taskId: "T" });
    json(res, 200, { errorId: 0, status: "processing" }); // never ready
  });
  try {
    await assert.rejects(
      () => solveTurnstileAgainst(solver.url, {
        apiKey: "k", websiteURL: "https://x", websiteKey: "0xK",
        timeoutMs: 120, firstPollDelayMs: 10, pollIntervalMs: 10,
      }),
      /求解超时/,
    );
  } finally {
    await solver.close();
  }
});

test("403 VERIFICATION_FAILED 会重新求解一次", async () => {
  clearSiteKeyCache();
  // Upstream really calls Cloudflare siteverify, so a stale/replayed token
  // comes back 403 rather than 400. One fresh solve should recover it.
  let hits = 0;
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(404); return res.end(); }
    hits++;
    if (hits === 1) return json(res, 403, { message: "Captcha verification failed", code: "VERIFICATION_FAILED" });
    if (req.headers["x-captcha-response"] === "FRESH") return json(res, 200, { user: { id: "u3" } });
    json(res, 403, { code: "VERIFICATION_FAILED" });
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xK", timeoutMs: 5_000 },
    });
    const u = await withStubbedSolve(mod, () => "FRESH", () => c.signUp("a@b.com", "pw", "n"));
    assert.equal(u.id, "u3");
  } finally {
    await up.close();
  }
});

test("人机验证失败不得把账号标记为已死", async () => {
  // isAccountDead treats a bare 403 as permanently dead. A captcha rejection
  // is a solver problem, not an account problem — misclassifying it would
  // disable healthy accounts on every bad solve.
  const { isAccountDead, ApiError: AE } = await import("../src/pool/contextai.mjs");
  assert.equal(
    isAccountDead(new AE("sign-in", 403, '{"code":"VERIFICATION_FAILED"}')), false);
  assert.equal(
    isAccountDead(new AE("sign-up", 400, '{"code":"MISSING_RESPONSE"}')), false);
  // Genuinely dead credentials must still be detected.
  assert.equal(
    isAccountDead(new AE("sign-in", 400, '{"code":"INVALID_USERNAME_OR_PASSWORD"}')), true);
  assert.equal(isAccountDead(new AE("sign-in", 401, "unauthorized")), true);
});

test("非 captcha 的 403 仍按原样抛出，不触发求解", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => json(res, 403, { code: "FORBIDDEN_ORIGIN" }));
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { apiKey: "k", siteKey: "0xK", timeoutMs: 5_000 },
    });
    let solved = 0;
    await assert.rejects(
      () => withStubbedSolve(mod, () => { solved++; return "T"; },
        () => c.signUp("a@b.com", "pw", "n")),
      /FORBIDDEN_ORIGIN/,
    );
    assert.equal(solved, 0);
  } finally {
    await up.close();
  }
});

test("CAPTCHA_MODE=off 时不求解并给出明确原因", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => json(res, 400, MISSING));
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      captcha: { mode: "off", apiKey: "k", siteKey: "0xK" },
    });
    await assert.rejects(() => c.signUp("a@b.com", "pw", "n"), /CAPTCHA_MODE=off/);
    assert.equal(up.requests.length, 1, "关闭时不应重放");
  } finally {
    await up.close();
  }
});

test("browser 模式不要求 CAPSOLVER_API_KEY", async () => {
  clearSiteKeyCache();
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(404); return res.end(); }
    if (req.headers["x-captcha-response"]) return json(res, 200, { user: { id: "u4" } });
    json(res, 400, MISSING);
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      // No apiKey at all — browser mode must not demand one.
      captcha: { mode: "browser", siteKey: "0xK", headless: false, timeoutMs: 5_000 },
    });
    let mode = null;
    const u = await withStubbedSolve(mod, (o) => { mode = o.mode; return "T"; },
      () => c.signUp("a@b.com", "pw", "n"));
    assert.equal(u.id, "u4");
    assert.equal(mode, "browser", "应把 mode 透传给求解器");
  } finally {
    await up.close();
  }
});

test("默认 mode 为 capsolver（未显式配置时）", async () => {
  const { config } = await import("../src/core/config.mjs");
  assert.equal(config.registrar.captcha.mode, "capsolver");
  // Headless defaults to true: it works once the UA is overridden (measured
  // 6/6 at ~8.2s), and a server with no display has no other option.
  assert.equal(config.registrar.captcha.headless, true);
});

test("findBrowser 能定位本机浏览器或明确返回 null", async () => {
  const { findBrowser } = await import("../src/pool/captcha-browser.mjs");
  assert.equal(findBrowser("Z:\\no\\such\\browser.exe"), null);
  const found = findBrowser("");
  assert.ok(found === null || typeof found === "string");
});

test("token 必须跨 429 退避重试存活，不得重复求解", async () => {
  clearSiteKeyCache();
  // Regression: `headers` is rebuilt inside the retry callback, so a token
  // stored only there was dropped whenever a 429 landed between solving and
  // succeeding — paying CapSolver for a solve, discarding it, then failing
  // with MISSING_RESPONSE. Under the sustained 429s seen in production this
  // burned balance on every attempt.
  let n = 0;
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(404); return res.end(); }
    n++;
    const tok = req.headers["x-captcha-response"];
    if (!tok) return json(res, 400, MISSING);
    if (n <= 3) { res.writeHead(429); return res.end("rate limited"); }
    json(res, 200, { token: "sess" });
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false, backoffBaseMs: 10, backoffMaxMs: 20,
      captcha: { mode: "capsolver", apiKey: "k", siteKey: "0xK", timeoutMs: 5_000 },
    });
    let solves = 0;
    const r = await withStubbedSolve(mod, () => `TOK${++solves}`,
      () => c.signIn("a@b.com", "pw"));
    assert.equal(r.token, "sess");
    assert.equal(solves, 1, "429 重试必须复用已有 token，而不是重新求解");
    // Every request after the first solve must still carry the header.
    const withTok = up.requests.filter((q) => q.headers["x-captcha-response"]);
    assert.ok(withTok.length >= 2, "token 应在后续重试中持续携带");
  } finally {
    await up.close();
  }
});

test("并发求解必须分配互不冲突的调试端口", async () => {
  // Regression: the port was `9200 + Date.now() % 700`. Under concurrency=3
  // all three registrations enter within the same millisecond and derive the
  // SAME port; Chrome doesn't fail loudly on a taken debugging port, so the
  // losers open a window that never gets a debugger and hang until timeout.
  // That was the "browser opens but the captcha never loads" report.
  const { __freePortForTest } = await import("../src/pool/captcha-browser.mjs");
  const ports = await Promise.all(Array.from({ length: 12 }, () => __freePortForTest()));
  assert.equal(new Set(ports).size, ports.length, "并发取到的端口必须互不相同");
  for (const p of ports) assert.ok(p > 1024 && p < 65536, `端口越界: ${p}`);
});

test("浏览器求解不得使用注册代理（Chrome 无法传代理认证）", async () => {
  clearSiteKeyCache();
  // Regression: the solve was routed through the registration egress. Chrome's
  // --proxy-server carries no credentials, so an authenticated pool proxy
  // swallowed every request including the Turnstile script — window opened,
  // stuck on "正在完成人机验证…", timed out with turnstile === undefined.
  // Measured: direct 7.6s ✔ / via pool proxy 30s ✖.
  // A Turnstile token is bound to the site key, not the solving IP, so the
  // solve is correct to go direct.
  const up = await serve((req, res) => {
    if (req.url === "/runtime-config.js") { res.writeHead(404); return res.end(); }
    if (req.headers["x-captcha-response"]) return json(res, 200, { user: { id: "u9" } });
    json(res, 400, MISSING);
  });
  const mod = await import("../src/pool/captcha.mjs");
  try {
    const c = new ContextClient({
      baseUrl: up.url, powEnabled: false,
      proxyUrl: "http://user:pass@10.0.0.1:3129",
      captcha: { mode: "browser", siteKey: "0xK", headless: false, timeoutMs: 5_000 },
    });
    let sawProxy;
    await withStubbedSolve(mod, (o) => { sawProxy = o.proxy; return "T"; },
      () => c.signUp("a@b.com", "pw", "n"));
    assert.ok(!sawProxy, `求解器不应收到代理，实际收到: ${sawProxy}`);
  } finally {
    await up.close();
  }
});

test("带认证的代理应立即报错，而不是空转到超时", async () => {
  const { solveWithBrowser } = await import("../src/pool/captcha-browser.mjs");
  await assert.rejects(
    () => solveWithBrowser({
      websiteURL: "https://example.com/x", websiteKey: "0xK",
      proxy: "http://user:pass@10.0.0.1:3129", timeoutMs: 1_000,
    }),
    /不支持带账号密码的代理/,
  );
});

/**
 * Swap the solver implementation for the duration of one call, via the seam
 * captcha.mjs exposes for exactly this purpose.
 */
async function withStubbedSolve(mod, impl, fn) {
  mod.__setSolver(async (opts) => impl(opts));
  try {
    return await fn();
  } finally {
    mod.__setSolver(null);
  }
}

const { findBrowser: findBrowserForSession } = await import("../src/pool/captcha-browser.mjs");
const HAS_BROWSER_FOR_SESSION = Boolean(findBrowserForSession(""));

describe("求解会话复用", { skip: HAS_BROWSER_FOR_SESSION ? false : "本机无浏览器" }, () => {
  test("同一会话可连续取得多个互不相同的令牌", async () => {
    // Tokens are single-use — replaying one gives 403 VERIFICATION_FAILED — so
    // registration must solve twice (sign-up, sign-in). Doing the second solve
    // in a fresh browser timed out after 120s about 9 seconds after the first
    // succeeded; one session solving twice took 3.7s then 2.7s, because the
    // profile already carries Cloudflare's clearance state.
    const { CaptchaSession } = await import("../src/pool/captcha-session.mjs");
    const s = new CaptchaSession({
      origin: "https://workspace.context.ai",
      siteKey: "0x4AAAAAAEK81_bky6MwoH4U",
      headless: true,
      timeoutMs: 60_000,
    });
    try {
      const a = await s.solve();
      const b = await s.solve();
      assert.ok(a.length > 100, "令牌过短");
      assert.notEqual(a, b, "两次求解必须返回不同令牌");
    } finally {
      await s.close();
    }
  });

  test("close() 释放浏览器进程", async () => {
    const { CaptchaSession } = await import("../src/pool/captcha-session.mjs");
    const s = new CaptchaSession({
      origin: "https://workspace.context.ai",
      siteKey: "0x4AAAAAAEK81_bky6MwoH4U",
      headless: true, timeoutMs: 60_000,
    });
    await s.open();
    assert.ok(s.child, "应持有子进程");
    await s.close();
    // Leaking one Chrome per account would exhaust the host during a batch.
    assert.equal(s.child, null);
    assert.equal(s.cdp, null);
  });
});

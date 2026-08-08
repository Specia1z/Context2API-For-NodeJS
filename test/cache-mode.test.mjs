/**
 * Prompt-cache strategy tests.
 *
 * The three modes differ only in what they attach to the outgoing request, and
 * a mistake is SILENT: the request still succeeds, it just costs more (or
 * caches nothing). So these assert on the wire — what actually reaches the
 * upstream — rather than on internal state.
 *
 * Offline: the four protocol routes run against a mock upstream. No key needed.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";

let captured = [];
let app, baseUrl, cfg;

const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    try {
      captured.push(JSON.parse(body));
    } catch {
      captured.push(null);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }),
    );
  });
});

before(async () => {
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  process.env.CONTEXT_GATEWAY_URL = `http://127.0.0.1:${upstream.address().port}/v1/ai`;
  process.env.CONTEXT_API_KEY = "ctx_test_key_for_cache_mode_assertions";
  process.env.ENABLE_UPSTREAM_SENTINEL = "false";

  cfg = await import("../src/config.mjs");
  const { registerAnthropicRoutes } = await import("../src/anthropic.mjs");
  const { registerOpenAIRoutes } = await import("../src/openai.mjs");
  const { registerResponsesRoutes } = await import("../src/responses.mjs");
  const { registerGeminiRoutes } = await import("../src/gemini.mjs");

  app = express();
  app.use(express.json({ limit: "10mb" }));
  registerAnthropicRoutes(app);
  registerOpenAIRoutes(app);
  registerResponsesRoutes(app);
  registerGeminiRoutes(app);

  await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${s.address().port}`;
      app.__server = s;
      r();
    });
  });
});

after(async () => {
  await new Promise((r) => app.__server.close(r));
  await new Promise((r) => upstream.close(r));
});

beforeEach(() => {
  captured = [];
  cfg.setCacheSettings({ mode: "manual", ttlStable: 300, ttlTail: 300, autoTtl: "5m" });
});

const post = (path, body) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const ANTHROPIC_REQ = {
  model: "claude-haiku-4-5",
  max_tokens: 16,
  system: "You are a careful assistant.",
  messages: [{ role: "user", content: "hello" }],
};

/**
 * Every cache_control marker the request carries.
 *
 * Markers live at TWO levels and both matter: the folded system prompt carries
 * one on the MESSAGE (its content stays a plain string), while the conversation
 * tail carries one on the last content PART. Scanning only parts silently misses
 * the stable-prefix breakpoint.
 */
function markers(body) {
  const out = [];
  for (const m of body?.prompt ?? []) {
    const messageLevel = m?.providerOptions?.anthropic?.cacheControl;
    if (messageLevel) out.push(messageLevel);
    for (const p of Array.isArray(m.content) ? m.content : []) {
      const cc = p?.providerOptions?.anthropic?.cacheControl;
      if (cc) out.push(cc);
    }
  }
  return out;
}

describe("cache mode: manual", () => {
  test("places breakpoints and sends no gateway caching option", async () => {
    await post("/v1/messages", ANTHROPIC_REQ);
    const body = captured[0];
    assert.ok(markers(body).length > 0, "expected cache_control breakpoints");
    assert.equal(
      body?.providerOptions?.gateway?.caching,
      undefined,
      "manual mode must not ask the gateway to cache as well — that would double up",
    );
  });

  test("TTL choice reaches the wire", async () => {
    cfg.setCacheSettings({ mode: "manual", ttlStable: 3600, ttlTail: 300 });
    await post("/v1/messages", ANTHROPIC_REQ);
    const ttls = markers(captured[0]).map((c) => c.ttl);
    assert.ok(ttls.includes("1h"), `expected a 1h breakpoint, got ${JSON.stringify(ttls)}`);
    assert.ok(ttls.includes("5m"), `expected a 5m breakpoint, got ${JSON.stringify(ttls)}`);
  });
});

describe("cache mode: auto", () => {
  test("sends caching:auto and places NO manual breakpoints", async () => {
    cfg.setCacheSettings({ mode: "auto", autoTtl: "5m" });
    await post("/v1/messages", ANTHROPIC_REQ);
    const body = captured[0];
    assert.equal(body?.providerOptions?.gateway?.caching, "auto");
    assert.equal(
      markers(body).length,
      0,
      "auto mode must leave the messages unmarked — the gateway inserts its own",
    );
  });

  test("uses camelCase cacheTtl, not the documented snake_case", async () => {
    // Verified against the live gateway: `cache_ttl` (as Vercel documents it)
    // is silently ignored and falls back to 5m; only `cacheTtl` takes effect.
    // A rename here would be an invisible cost regression, so pin it.
    cfg.setCacheSettings({ mode: "auto", autoTtl: "1h" });
    await post("/v1/messages", ANTHROPIC_REQ);
    const gw = captured[0]?.providerOptions?.gateway ?? {};
    assert.equal(gw.cacheTtl, "1h");
    assert.equal(gw.cache_ttl, undefined, "snake_case is ignored upstream — do not emit it");
  });

  test("rejects an unsupported TTL instead of forwarding it", async () => {
    // The upstream drops bad values SILENTLY (no warning), so the guard has to
    // be here or a typo would quietly halve the cache lifetime.
    cfg.setCacheSettings({ mode: "auto", autoTtl: "1h" });
    cfg.setCacheSettings({ autoTtl: "9h" });
    assert.equal(cfg.getCacheSettings().autoTtl, "1h", "invalid TTL must be ignored");
  });
});

describe("cache mode: off", () => {
  test("sends neither breakpoints nor a gateway caching option", async () => {
    cfg.setCacheSettings({ mode: "off" });
    await post("/v1/messages", ANTHROPIC_REQ);
    const body = captured[0];
    assert.equal(markers(body).length, 0);
    assert.equal(body?.providerOptions?.gateway?.caching, undefined);
  });

  test("system prompt still reaches the model", async () => {
    // Regression guard: manual mode folds `system` into the messages, off mode
    // must keep passing it top-level. Dropping it would silently change
    // behaviour for every request rather than erroring.
    cfg.setCacheSettings({ mode: "off" });
    await post("/v1/messages", ANTHROPIC_REQ);
    const roles = (captured[0]?.prompt ?? []).map((m) => m.role);
    assert.ok(roles.includes("system"), `system prompt lost; roles=${JSON.stringify(roles)}`);
  });
});

describe("cache mode applies across all four protocols", () => {
  const CASES = [
    ["anthropic", "/v1/messages", ANTHROPIC_REQ],
    [
      "openai",
      "/v1/chat/completions",
      { model: "anthropic/claude-haiku-4.5", messages: [{ role: "user", content: "hi" }] },
    ],
    [
      "responses",
      "/v1/responses",
      { model: "anthropic/claude-haiku-4.5", input: [{ role: "user", content: "hi" }] },
    ],
    [
      "gemini",
      "/v1beta/models/gemini-2.5-flash:generateContent",
      { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    ],
  ];

  for (const [name, path, body] of CASES) {
    test(`${name} forwards caching:auto`, async () => {
      cfg.setCacheSettings({ mode: "auto", autoTtl: "5m" });
      await post(path, body);
      assert.equal(
        captured[0]?.providerOptions?.gateway?.caching,
        "auto",
        `${name} did not forward the auto-cache option`,
      );
    });
  }

  test("openai keeps its own providerOptions alongside gateway options", async () => {
    // responses/anthropic merge gateway opts into an existing providerOptions
    // object; a careless spread would clobber openai/anthropic-specific keys.
    cfg.setCacheSettings({ mode: "auto" });
    await post("/v1/responses", {
      model: "anthropic/claude-haiku-4.5",
      input: [{ role: "user", content: "hi" }],
      reasoning: { effort: "low" },
    });
    const po = captured[0]?.providerOptions ?? {};
    assert.equal(po.gateway?.caching, "auto");
    assert.ok(po.openai, "openai provider options were dropped when merging gateway options");
  });
});

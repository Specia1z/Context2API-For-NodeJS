/**
 * Live end-to-end tests against the real upstream gateway.
 *
 * These are NOT unit tests — they spend a small amount of real credits and
 * require a working ctx_ key. Their job is to answer the one question that
 * pure mocks cannot: "does this SDK version still speak the protocol that
 * workspace.context.ai actually implements?"
 *
 * That question has already bitten once: the v5→v7 bump changed the
 * language-model spec header from 2 to 4 and started rejecting system messages
 * in `messages`. Both were only discoverable against the live endpoint.
 *
 * Run:  node --test test/live.test.mjs
 * Skip: unset CONTEXT_API_KEY (the whole suite self-skips rather than failing)
 */
import { test, before, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createGateway, generateText, streamText, tool, jsonSchema } from "ai";

const BASE = "https://workspace.context.ai/api/inference/vercel/v1/ai";
const MODEL = "anthropic/claude-haiku-4.5";

/**
 * Anthropic will not create a cache entry below a per-model minimum (~2048
 * tokens for Haiku). A payload under it reports zero cache writes and looks
 * exactly like a broken cache implementation — this constant exists so that
 * trap is named rather than rediscovered. Keep test payloads well above it.
 */
const CACHE_MIN_TOKENS = 2048;
const BIG = "The quick brown fox jumps over the lazy dog. ".repeat(400); // ~4400 tok

function resolveKey() {
  const fromEnv = (process.env.CONTEXT_API_KEY || "").split(/[,\n]/)[0]?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync(".probekey")) return readFileSync(".probekey", "utf8").trim();
  return "";
}

const KEY = resolveKey();
const skip = KEY ? false : "no CONTEXT_API_KEY / .probekey — skipping live tests";

describe("upstream gateway protocol", { skip }, () => {
  let gw;
  before(() => {
    gw = createGateway({ baseURL: BASE, apiKey: KEY });
  });

  test("generateText returns text and usage", async () => {
    const r = await generateText({
      model: gw(MODEL),
      prompt: "say OK",
      maxOutputTokens: 5,
    });
    assert.match(r.text, /OK/i);
    assert.ok(r.usage.inputTokens > 0, "inputTokens should be positive");
    assert.ok(r.usage.outputTokens > 0, "outputTokens should be positive");
  });

  test("streamText yields deltas", async () => {
    const s = streamText({
      model: gw(MODEL),
      prompt: "count 1 2 3",
      maxOutputTokens: 20,
    });
    let out = "";
    for await (const d of s.textStream) out += d;
    assert.ok(out.length > 0, "stream produced no text");
    const usage = await s.usage;
    assert.ok(usage.outputTokens > 0);
  });

  /**
   * The relay's credit-aware routing divides this cost by CREDITS_PER_DOLLAR to
   * decrement each key's balance. If the gateway ever stops sending it, routing
   * silently falls back to a rough local estimate — so assert it explicitly.
   */
  test("providerMetadata.gateway carries authoritative cost", async () => {
    const r = await generateText({
      model: gw(MODEL),
      prompt: "say OK",
      maxOutputTokens: 5,
    });
    const g = r.providerMetadata?.gateway;
    assert.ok(g, "providerMetadata.gateway missing");
    assert.ok(Number(g.cost) >= 0, `cost not numeric: ${g.cost}`);
  });

  test("tool calling round-trips with jsonSchema", async () => {
    const r = await generateText({
      model: gw(MODEL),
      prompt: "What is the weather in Paris? Use the tool.",
      tools: {
        get_weather: tool({
          description: "Get weather for a city",
          inputSchema: jsonSchema({
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          }),
        }),
      },
      maxOutputTokens: 200,
    });
    assert.equal(r.finishReason, "tool-calls");
    assert.equal(r.toolCalls?.[0]?.toolName, "get_weather");
    assert.match(JSON.stringify(r.toolCalls[0].input), /Paris/i);
  });

  /**
   * v7 rejects role:"system" inside `messages` by default, pointing callers at
   * the new `instructions` option. The relay cannot use `instructions`: it must
   * hang an ephemeral cacheControl breakpoint on the system block, and
   * `instructions` has nowhere to put per-message providerOptions. So it relies
   * on the `allowSystemInMessages` escape hatch instead.
   *
   * If a future SDK removes that flag, this test fails and the relay's entire
   * prompt-caching strategy needs rework — which is exactly the signal we want.
   */
  test("allowSystemInMessages still permits cached system blocks", async () => {
    const cc = { anthropic: { cacheControl: { type: "ephemeral" } } };
    const call = () =>
      generateText({
        model: gw(MODEL),
        allowSystemInMessages: true,
        messages: [
          { role: "system", content: BIG, providerOptions: cc },
          { role: "user", content: "say OK" },
        ],
        maxOutputTokens: 5,
      });

    const first = await call();
    const w = first.usage.inputTokenDetails?.cacheWriteTokens ?? 0;
    const r1 = first.usage.inputTokenDetails?.cacheReadTokens ?? 0;
    // Either we created the entry now, or a previous run's entry is still warm.
    assert.ok(
      w > CACHE_MIN_TOKENS || r1 > CACHE_MIN_TOKENS,
      `expected a cache write or read > ${CACHE_MIN_TOKENS}, got write=${w} read=${r1}`,
    );

    const second = await call();
    const r2 = second.usage.inputTokenDetails?.cacheReadTokens ?? 0;
    assert.ok(r2 > CACHE_MIN_TOKENS, `second call should read from cache, got ${r2}`);
  });

  test("system messages are still rejected WITHOUT the escape hatch", async () => {
    // Guards the inverse: if v7 ever silently re-allows bare system messages,
    // the comment explaining why we set allowSystemInMessages goes stale.
    await assert.rejects(
      () =>
        generateText({
          model: gw(MODEL),
          messages: [
            { role: "system", content: "be terse" },
            { role: "user", content: "hi" },
          ],
          maxOutputTokens: 5,
        }),
      /system messages are not allowed/i,
    );
  });
});

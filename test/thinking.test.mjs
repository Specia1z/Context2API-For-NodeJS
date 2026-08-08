/**
 * Extended-thinking negotiation tests.
 *
 * The two `thinking` shapes Anthropic accepts are MUTUALLY EXCLUSIVE per model,
 * and sending the wrong one is a hard 400 that kills the whole request. Verified
 * against the live gateway:
 *
 *   model                 thinking:adaptive   thinking:enabled
 *   claude-sonnet-4.6           ok                  ok
 *   claude-haiku-4.5           400                  ok
 *   claude-opus-4.8             ok                 400
 *   claude-opus-5               ok                 400
 *
 * So resolveThinking has to convert in BOTH directions. It previously only did
 * enabled→adaptive, which meant any client sending `adaptive` to a budget-only
 * model (haiku/sonnet-4.x) got a 400.
 *
 * Offline and deterministic: resolveThinking is pure.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { resolveThinking } from "../src/config.mjs";

/** Models the upstream requires `adaptive` for (rejects `enabled`). */
const ADAPTIVE_ONLY = [
  "anthropic/claude-opus-4.7",
  "anthropic/claude-opus-4.8",
  "anthropic/claude-opus-5",
  "anthropic/claude-sonnet-5",
  "anthropic/claude-fable-5",
];

/** Models the upstream requires `enabled` for (rejects `adaptive`). */
const BUDGET_ONLY = [
  "anthropic/claude-sonnet-4.6",
  "anthropic/claude-haiku-4.5",
  "anthropic/claude-opus-4.5",
  "anthropic/claude-opus-4.6",
];

describe("resolveThinking emits a shape the target model accepts", () => {
  for (const model of ADAPTIVE_ONLY) {
    test(`${model} always gets adaptive`, () => {
      for (const req of [{ type: "adaptive" }, { type: "enabled", budget_tokens: 1500 }]) {
        const out = resolveThinking(req, model);
        assert.equal(out.type, "adaptive", `client sent ${req.type}`);
        // Without display the model returns nothing visible at all.
        assert.equal(out.display, "summarized");
        assert.equal(out.budgetTokens, undefined, "adaptive carries no budget");
      }
    });
  }

  for (const model of BUDGET_ONLY) {
    test(`${model} always gets enabled+budget`, () => {
      for (const req of [{ type: "adaptive" }, { type: "enabled", budget_tokens: 1500 }]) {
        const out = resolveThinking(req, model);
        assert.equal(out.type, "enabled", `client sent ${req.type}`);
        assert.ok(out.budgetTokens > 0, "enabled requires a concrete budget");
      }
    });
  }
});

describe("budget handling", () => {
  test("preserves the client's budget on budget-only models", () => {
    const out = resolveThinking({ type: "enabled", budget_tokens: 4096 }, "anthropic/claude-haiku-4.5");
    assert.equal(out.budgetTokens, 4096);
  });

  test("supplies a default budget when down-converting adaptive", () => {
    // `adaptive` carries no budget, but `enabled` requires one — the conversion
    // has to invent a value rather than emit `budgetTokens: undefined`.
    const out = resolveThinking({ type: "adaptive" }, "anthropic/claude-haiku-4.5");
    assert.equal(out.type, "enabled");
    assert.equal(typeof out.budgetTokens, "number");
    assert.ok(out.budgetTokens >= 1024, "must meet Anthropic's documented minimum");
  });

  test("supplies a default when the client omits budget_tokens", () => {
    const out = resolveThinking({ type: "enabled" }, "anthropic/claude-haiku-4.5");
    assert.ok(out.budgetTokens >= 1024);
  });
});

describe("thinking off", () => {
  for (const [label, input] of [
    ["null", null],
    ["undefined", undefined],
    ["empty object", {}],
    ["unknown type", { type: "disabled" }],
  ]) {
    test(`${label} → no thinking options`, () => {
      assert.equal(resolveThinking(input, "anthropic/claude-opus-5"), null);
    });
  }
});

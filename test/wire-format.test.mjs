/**
 * Upstream wire-format tests for file parts (images / documents).
 *
 * Guards a cross-version schema drift that is INVISIBLE in source review: the
 * relay's four protocol converters all emit valid AI SDK v7 input, but the SDK
 * itself normalizes a file payload into a tagged union
 *     data: { type: "data", data: "<base64>" }
 * whereas the Context.ai gateway validates the older V3 scalar shape
 *     data: "<base64>" | Uint8Array | URL
 * and rejects the tagged form with a non-retryable 400 "Invalid input". Every
 * key hits the same validator, so failover cannot mask it — a single pasted
 * image kills the whole turn.
 *
 * gateway.mjs carries a compatibility shim that flattens the payload. These
 * tests pin its observable contract: what actually lands on the wire, driven
 * through the real Express routes of all four protocols against a mock
 * upstream. No network, no credits, no API key required.
 *
 * If the upstream later accepts the tagged union and the shim is removed, these
 * tests are what tells you they need updating too.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";

// The relay reads its key + gateway URL at module-import time, so both must be
// set before any src/ import. A fake key is enough: the mock upstream below
// never checks it.
const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    try {
      captured.push({ url: req.url, body: JSON.parse(body) });
    } catch {
      captured.push({ url: req.url, body: null });
    }
    // Minimal non-streaming AI-gateway response: enough for the SDK to finish
    // without erroring, so the handler completes and we can inspect the wire.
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

let captured = [];
let app, baseUrl;

before(async () => {
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const port = upstream.address().port;
  process.env.CONTEXT_GATEWAY_URL = `http://127.0.0.1:${port}/v1/ai`;
  process.env.CONTEXT_API_KEY = "ctx_test_key_for_wire_format_assertions";
  process.env.ENABLE_UPSTREAM_SENTINEL = "false";
  // Prompt caching rewrites message structure; keep it off so these tests
  // observe the file part alone.
  process.env.ENABLE_PROMPT_CACHE = "false";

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
});

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF_B64 = Buffer.from("%PDF-1.4 fake").toString("base64");

async function post(path, body) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Every file part that reached the upstream, across all captured requests. */
function wireFileParts() {
  return captured
    .flatMap((c) => c.body?.prompt ?? [])
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p?.type === "file");
}

/**
 * The core invariant. `data` must be a bare base64/URL string — never v7's
 * tagged `{type:"data",data}` object, and never a Uint8Array (which would
 * JSON-serialize to {"0":1,"1":2,…} and fail validation just as hard).
 */
function assertFlatFileData(parts, context) {
  assert.ok(parts.length > 0, `${context}: no file part reached the upstream`);
  for (const p of parts) {
    assert.equal(
      typeof p.data,
      "string",
      `${context}: data must be a flat string, got ${
        p.data === null ? "null" : typeof p.data
      } ${JSON.stringify(p.data).slice(0, 120)}`,
    );
  }
}

describe("file parts reach the upstream in the V3 flat shape", () => {
  test("anthropic /v1/messages — base64 image block", async () => {
    await post("/v1/messages", {
      model: "claude-haiku-4-5",
      max_tokens: 16,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1 } },
          ],
        },
      ],
    });
    const parts = wireFileParts();
    assertFlatFileData(parts, "anthropic image");
    assert.equal(parts[0].data, PNG_1X1, "payload must survive unchanged");
  });

  test("anthropic /v1/messages — base64 document block", async () => {
    await post("/v1/messages", {
      model: "claude-haiku-4-5",
      max_tokens: 16,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "read this" },
            {
              type: "document",
              source: { type: "base64", media_type: "application/pdf", data: PDF_B64 },
            },
          ],
        },
      ],
    });
    assertFlatFileData(wireFileParts(), "anthropic document");
  });

  test("openai /v1/chat/completions — image_url data URL", async () => {
    await post("/v1/chat/completions", {
      model: "anthropic/claude-haiku-4.5",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1}` } },
          ],
        },
      ],
    });
    assertFlatFileData(wireFileParts(), "openai image_url");
  });

  test("responses /v1/responses — input_image and input_file", async () => {
    await post("/v1/responses", {
      model: "anthropic/claude-haiku-4.5",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "review these" },
            { type: "input_image", image_url: `data:image/png;base64,${PNG_1X1}` },
            {
              type: "input_file",
              filename: "a.pdf",
              file_data: `data:application/pdf;base64,${PDF_B64}`,
            },
          ],
        },
      ],
    });
    const parts = wireFileParts();
    assertFlatFileData(parts, "responses input_image/input_file");
    assert.equal(parts.length, 2, "both the image and the file must arrive");
  });

  test("gemini :generateContent — inlineData image and PDF", async () => {
    await post("/v1beta/models/gemini-2.5-flash:generateContent", {
      contents: [
        {
          role: "user",
          parts: [
            { text: "what is this" },
            { inlineData: { mimeType: "image/png", data: PNG_1X1 } },
            { inlineData: { mimeType: "application/pdf", data: PDF_B64 } },
          ],
        },
      ],
    });
    const parts = wireFileParts();
    assertFlatFileData(parts, "gemini inlineData");
    assert.equal(parts.length, 2, "both inline parts must arrive");
  });

  test("gemini fileData preserves the client's declared mimeType", async () => {
    // Regression: the pre-v7 code routed image/* fileData through an `image`
    // content part carrying only the URI, dropping the declared mimeType — the
    // SDK then fell back to the bare top-level "image". A provider that selects
    // a decoder by media type was being told less than the client actually knew.
    await post("/v1beta/models/gemini-2.5-flash:generateContent", {
      contents: [
        {
          role: "user",
          parts: [
            { text: "describe" },
            { fileData: { mimeType: "image/webp", fileUri: "https://e.com/a.webp" } },
          ],
        },
      ],
    });
    const parts = wireFileParts();
    assert.equal(parts.length, 1);
    assert.equal(parts[0].mediaType, "image/webp", "declared mimeType must survive");
  });

  test("text-only requests carry no file part and still succeed", async () => {
    const r = await post("/v1/messages", {
      model: "claude-haiku-4-5",
      max_tokens: 16,
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(r.status, 200);
    assert.equal(wireFileParts().length, 0);
  });

  test("no protocol emits a deprecated content part", async () => {
    // v7 deprecated { type:"image", image } in favour of { type:"file", data,
    // mediaType }. The SDK still ACCEPTS the old form and normalizes it, so the
    // wire bytes look identical either way — inspecting the request body cannot
    // detect a regression here. The only observable signal is the SDK's own
    // deprecation warning, so assert on that: AI_SDK_LOG_WARNINGS accepts a
    // function and receives every warning the SDK raises.
    const seen = [];
    const prev = globalThis.AI_SDK_LOG_WARNINGS;
    globalThis.AI_SDK_LOG_WARNINGS = ({ warnings }) => seen.push(...warnings);
    try {
      // One request per protocol, each carrying the media shapes it supports.
      await post("/v1/messages", {
        model: "claude-haiku-4-5",
        max_tokens: 16,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "url", url: "https://e.com/a.png" } },
              { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1 } },
              { type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF_B64 } },
            ],
          },
        ],
      });
      await post("/v1/chat/completions", {
        model: "anthropic/claude-haiku-4.5",
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1}` } }],
          },
        ],
      });
      await post("/v1/responses", {
        model: "anthropic/claude-haiku-4.5",
        input: [
          {
            role: "user",
            content: [
              { type: "input_image", image_url: `data:image/png;base64,${PNG_1X1}` },
              { type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF_B64}` },
            ],
          },
        ],
      });
      await post("/v1beta/models/gemini-2.5-flash:generateContent", {
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: "image/png", data: PNG_1X1 } },
              { fileData: { mimeType: "image/webp", fileUri: "https://e.com/a.webp" } },
            ],
          },
        ],
      });
    } finally {
      globalThis.AI_SDK_LOG_WARNINGS = prev;
    }

    const deprecations = seen.filter((w) => w?.type === "deprecated");
    assert.deepEqual(
      deprecations.map((w) => w.setting ?? w.message),
      [],
      "a protocol converter is still emitting a deprecated content part",
    );
  });
});

describe("shim unit behaviour", () => {
  let transform;
  before(async () => {
    const { __downgradeFileParts } = await import("../src/gateway.mjs");
    transform = (prompt) =>
      __downgradeFileParts.transformParams({ type: "generate", params: { prompt } });
  });

  test("encodes Uint8Array rather than passing it through", async () => {
    // Regression: a raw Uint8Array JSON-serializes to {"0":1,…}. Flattening the
    // tag without encoding the bytes swaps one 400 for another.
    const out = await transform([
      {
        role: "user",
        content: [
          { type: "file", mediaType: "application/pdf", data: { type: "data", data: new Uint8Array([1, 2, 3]) } },
        ],
      },
    ]);
    assert.equal(out.prompt[0].content[0].data, Buffer.from([1, 2, 3]).toString("base64"));
  });

  test("stringifies URL data", async () => {
    const out = await transform([
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: { type: "url", url: new URL("https://e.com/a.png") } },
        ],
      },
    ]);
    assert.equal(out.prompt[0].content[0].data, "https://e.com/a.png");
  });

  test("flattens file parts nested in tool results", async () => {
    const out = await transform([
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "screenshot",
            output: {
              type: "content",
              value: [
                { type: "text", text: "here" },
                { type: "file", mediaType: "image/png", data: { type: "data", data: PNG_1X1 } },
              ],
            },
          },
        ],
      },
    ]);
    assert.equal(out.prompt[0].content[0].output.value[1].data, PNG_1X1);
  });

  test("passes text-only prompts through by reference (no needless copying)", async () => {
    const prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
    const out = await transform(prompt);
    assert.equal(out.prompt, prompt, "unchanged prompts must not be reallocated");
  });

  test("leaves an unrecognized data tag untouched", async () => {
    // Forward-compat: an unknown future variant should surface as a visible
    // upstream error, not be silently mangled into something wrong.
    const data = { type: "reference", reference: { openai: "file-123" } };
    const out = await transform([
      { role: "user", content: [{ type: "file", mediaType: "application/pdf", data }] },
    ]);
    assert.deepEqual(out.prompt[0].content[0].data, data);
  });
});

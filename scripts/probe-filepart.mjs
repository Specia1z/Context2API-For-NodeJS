/**
 * Upstream file-part schema probe (throwaway diagnostic — safe to delete).
 *
 * Question this answers: the upstream rejects AI SDK v7's file parts with
 *   400 "Invalid input"  path: ["prompt", N, "content", 1]
 *   'expected string, received object' / 'Input not instance of Uint8Array'
 * because v7 sends the tagged union
 *   data: { type: "data", data: "<b64>" }
 * while the upstream still validates the V3 shape
 *   data: "<b64>" | Uint8Array | URL
 *
 * Rather than infer, this sends BOTH shapes at the real gateway and reports
 * which the upstream accepts. Payload is a 1x1 PNG and maxOutputTokens=1, so
 * the credit cost is negligible (two requests).
 *
 * Run: node scripts/probe-filepart.mjs
 */
import "dotenv/config";
import { createGateway, generateText, wrapLanguageModel } from "ai";

// Silence the deprecation notice for the "image" content part — expected here,
// and it drowns out the actual result.
globalThis.AI_SDK_LOG_WARNINGS = false;

const GATEWAY_URL =
  process.env.CONTEXT_GATEWAY_URL ||
  "https://workspace.context.ai/api/inference/vercel/v1/ai";
const MODEL = process.env.PROBE_MODEL || "anthropic/claude-haiku-4.5";

const key = (process.env.CONTEXT_API_KEY || "").split(/[,\n]/)[0]?.trim();
if (!key) {
  console.error("No CONTEXT_API_KEY in .env — cannot probe.");
  process.exit(1);
}

// Smallest possible real PNG: 1x1 transparent pixel (67 bytes).
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * Flattens v7's tagged file data back to the V3 scalar the upstream expects.
 * Uint8Array is converted explicitly: left raw it would JSON-serialize to
 * {"0":1,"1":2,...}, which fails validation just as hard as the tagged object.
 */
function flattenFileData(d) {
  if (!d || typeof d !== "object" || d instanceof Uint8Array || d instanceof URL) return d;
  switch (d.type) {
    case "data":
      return d.data instanceof Uint8Array ? Buffer.from(d.data).toString("base64") : d.data;
    case "url":
      return d.url instanceof URL ? d.url.toString() : d.url;
    case "text":
      return Buffer.from(String(d.text), "utf-8").toString("base64");
    default:
      return d;
  }
}

const downgradeFileParts = {
  transformParams: async ({ params }) => ({
    ...params,
    prompt: params.prompt.map((m) => {
      if (!Array.isArray(m.content)) return m;
      return {
        ...m,
        content: m.content.map((p) =>
          p.type === "file" || p.type === "reasoning-file"
            ? { ...p, data: flattenFileData(p.data) }
            : p,
        ),
      };
    }),
  }),
};

// Capture the exact bytes that go on the wire, so the report shows what was
// actually sent rather than what we believe was sent.
let lastWireDataField;
function makeGateway() {
  return createGateway({
    baseURL: GATEWAY_URL,
    apiKey: key,
    fetch: async (url, init) => {
      try {
        const prompt = JSON.parse(init.body)?.prompt ?? [];
        const filePart = prompt
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .find((p) => p?.type === "file");
        lastWireDataField = filePart ? filePart.data : "<no file part on wire>";
      } catch {
        lastWireDataField = "<unparseable body>";
      }
      return fetch(url, init);
    },
  });
}

const messages = [
  {
    role: "user",
    content: [
      { type: "text", text: "Reply with the single word: ok" },
      { type: "image", image: `data:image/png;base64,${PNG_1X1}`, mediaType: "image/png" },
    ],
  },
];

async function attempt(label, useMiddleware) {
  const gw = makeGateway();
  const model = useMiddleware
    ? wrapLanguageModel({ model: gw(MODEL), middleware: downgradeFileParts })
    : gw(MODEL);

  process.stdout.write(`\n── ${label}\n`);
  try {
    const r = await generateText({ model, messages, maxOutputTokens: 1 });
    console.log(`   wire data field : ${JSON.stringify(lastWireDataField)}`);
    console.log(`   RESULT          : ACCEPTED (finish=${r.finishReason})`);
    return true;
  } catch (e) {
    console.log(`   wire data field : ${JSON.stringify(lastWireDataField)}`);
    const status = e?.statusCode ?? e?.cause?.statusCode ?? "?";
    const body = e?.cause?.responseBody;
    console.log(`   RESULT          : REJECTED (HTTP ${status}) ${e?.message ?? ""}`);
    if (body) console.log(`   upstream says   : ${String(body).slice(0, 400)}`);
    return false;
  }
}

console.log(`gateway : ${GATEWAY_URL}`);
console.log(`model   : ${MODEL}`);
console.log(`key     : ${key.slice(0, 12)}…${key.slice(-4)}`);

const taggedOk = await attempt("A: v7 default — data as tagged union {type:'data',data}", false);
const flatOk = await attempt("B: flattened   — data as bare base64 string", true);

console.log("\n────────────────────────── verdict ──────────────────────────");
if (!taggedOk && flatOk) {
  console.log("Confirmed: upstream requires the V3 flat shape. The middleware fixes it.");
} else if (taggedOk && flatOk) {
  console.log("Both shapes accepted — file parts are NOT the cause. Look elsewhere.");
} else if (taggedOk && !flatOk) {
  console.log("Inverted: upstream wants the tagged shape. Do NOT add the middleware.");
} else {
  console.log("Both REJECTED — the problem is not the data field alone. Read the");
  console.log("upstream messages above; images may be unsupported on this model/key.");
}

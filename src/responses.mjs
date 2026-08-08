import { generateText, streamText } from "ai";
import {
  runWithFailover,
  streamWithFailover,
  recordUsage,
  getGatewayCount,
  isDrainModel,
  keyLabel,
} from "./gateway.mjs";
import {
  authMiddleware,
  extractUpstreamError,
  clientErrorMessage,
  extractUsage,
  openaiErrorType,
  randomId,
  getSessionId,
  roughInputTokens,
  abortSignalForRequest,
  isAbortError,
  startSseKeepAlive,
  filePart,
  imageFilePart,
} from "./util.mjs";
import { logRequest, logRequestError, silenceSdkError, debugLog } from "./core/reqlog.mjs";
import { resolveModel, manualCacheEnabled, gatewayCacheOptions, withCacheBreakpoints } from "./config.mjs";
import { convertOpenAITools } from "./openai.mjs";

// ==========================================================================
//  OPENAI RESPONSES /v1/responses  (Codex compatible)
// ==========================================================================

/** Convert a Responses `tool_choice` to AI SDK toolChoice. */
function convertResponsesToolChoice(toolChoice) {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === "string") {
    const map = { auto: "auto", none: "none", required: "required" };
    return map[toolChoice] || "auto";
  }
  // Responses uses a FLAT shape: { type:"function", name:"..." }. Codex forces a
  // custom (freeform) tool the same way: { type:"custom", name:"..." }.
  if ((toolChoice.type === "function" || toolChoice.type === "custom") && toolChoice.name) {
    return { type: "tool", toolName: toolChoice.name };
  }
  return "auto";
}

// Property under which a custom tool's freeform payload is carried once the tool
// is adapted into a function tool (see normalizeResponsesTools).
const CUSTOM_TOOL_INPUT_KEY = "input";

/**
 * Codex sends `apply_patch` (and other freeform tools) as CUSTOM tools:
 *   { type:"custom", name, description, format:{ type:"grammar", syntax, definition } }
 * These carry NO `parameters` — the input is freeform text constrained by a
 * grammar, and the model is expected to emit a `custom_tool_call` whose `input`
 * is the raw payload. Upstream Claude models have no freeform-tool concept, so
 * convertOpenAITools would degrade a custom tool into a param-less function
 * (properties:{}) — leaving the model nowhere to put the patch, which surfaces
 * client-side as "apply_patch input doesn't match its freeform requirements".
 *
 * We instead adapt each custom tool into a function tool with a single required
 * `input` string (seeding the description with the grammar so the model still
 * follows the envelope), and remember its name so the response path can re-emit
 * the function_call as a custom_tool_call. Returns { tools, customToolNames }.
 */
function normalizeResponsesTools(tools) {
  const customToolNames = new Set();
  if (!Array.isArray(tools)) return { tools, customToolNames };
  const normalized = tools.map((t) => {
    if (t?.type !== "custom" || !t.name) return t;
    customToolNames.add(t.name);
    const grammar = t.format?.definition;
    const description = [
      t.description,
      grammar && `The "${CUSTOM_TOOL_INPUT_KEY}" string must follow this ${t.format?.syntax || "text"} grammar exactly:\n${grammar}`,
    ].filter(Boolean).join("\n\n");
    return {
      type: "function",
      name: t.name,
      description: description || `Call ${t.name} with its complete freeform payload in "${CUSTOM_TOOL_INPUT_KEY}".`,
      parameters: {
        type: "object",
        properties: { [CUSTOM_TOOL_INPUT_KEY]: { type: "string", description: "The complete freeform tool input payload, verbatim." } },
        required: [CUSTOM_TOOL_INPUT_KEY],
      },
    };
  });
  return { tools: normalized, customToolNames };
}

// ==========================================================================
//  Codex remote compaction v2
// ==========================================================================
// Codex classifies OpenAI-compatible relays as remote-compaction-v2 capable, so
// its `/compact` command (and automatic context-limit compaction) does NOT send
// a plain "summarize" turn. Instead it appends a sentinel item to `input`:
//   { "type": "compaction_trigger" }
// and expects the stream to return EXACTLY ONE output item deserializable as
//   { "type": "compaction"|"compaction_summary", "encrypted_content": "..." }
// Anything else fails Codex with "expected exactly one compaction output item".
//
// The upstream (Claude) has no native encrypted-reasoning compaction, so we make
// the model produce a plain summary, then carry that summary as our OWN opaque
// payload inside `encrypted_content`. Codex never reads it — it only stores the
// item and resends it verbatim on later turns, at which point we decode it back
// into a Claude-visible summary message. (See oracle notes: codex-rs
// compact_remote_v2.rs / models.rs / sse/responses.rs.)

const COMPACTION_TRIGGER_TYPE = "compaction_trigger";
const COMPACTION_ITEM_TYPES = new Set(["compaction", "compaction_summary"]);
const COMPACTION_ENVELOPE_TAG = "relay-summary-v1:";

// Prompt injected in place of the compaction_trigger. Mirrors the intent of
// Codex's built-in SUMMARIZATION_PROMPT: produce a self-contained summary the
// assistant can resume from, in plain prose (no tool calls).
const COMPACTION_SUMMARY_PROMPT =
  "You have reached the end of the available context window. Produce a detailed, " +
  "self-contained summary of the entire conversation above so the assistant can " +
  "continue seamlessly without the original messages. Capture: the user's goals " +
  "and requirements, key decisions, important facts and file paths, the current " +
  "state of the work, tool actions taken and their results, and any unresolved " +
  "or pending steps. Write it as plain prose for your own future reference. Do " +
  "not call any tools and do not ask questions — output only the summary.";

/** Detect a Codex compaction_trigger in the input array. */
function hasCompactionTrigger(input) {
  return Array.isArray(input) && input.some((it) => it?.type === COMPACTION_TRIGGER_TYPE);
}

/** Wrap a summary string into our opaque encrypted_content envelope (base64). */
function encodeCompactionSummary(summary) {
  return COMPACTION_ENVELOPE_TAG + Buffer.from(String(summary || ""), "utf8").toString("base64");
}

/** Decode encrypted_content produced by encodeCompactionSummary back to plain text.
 *  Tolerates plaintext / foreign payloads (returns them verbatim). */
function decodeCompactionSummary(enc) {
  if (typeof enc !== "string" || !enc) return "";
  if (enc.startsWith(COMPACTION_ENVELOPE_TAG)) {
    try {
      return Buffer.from(enc.slice(COMPACTION_ENVELOPE_TAG.length), "base64").toString("utf8");
    } catch { return ""; }
  }
  return enc; // opaque foreign payload or plaintext — surface as-is
}

/** Unwrap the freeform payload from a wrapped custom-tool argument (object or JSON string). */
function customToolInput(args) {
  if (args && typeof args === "object" && typeof args[CUSTOM_TOOL_INPUT_KEY] === "string") {
    return args[CUSTOM_TOOL_INPUT_KEY];
  }
  if (typeof args === "string") {
    try {
      const o = JSON.parse(args);
      if (o && typeof o[CUSTOM_TOOL_INPUT_KEY] === "string") return o[CUSTOM_TOOL_INPUT_KEY];
    } catch { /* not JSON — treat the whole string as the payload */ }
    return args;
  }
  return "";
}

/**
 * Convert a Responses API request into { system, messages } for the AI SDK.
 *
 * `input` may be a plain string or an array of typed items:
 *   - message              → user/assistant/system message (content: input_text/output_text parts)
 *   - function_call        → assistant tool-call (a top-level item, NOT nested in a message)
 *   - function_call_output → tool result (keyed by call_id)
 * Consecutive function_call items are gathered into one assistant turn; the
 * matching function_call_output becomes the tool turn immediately after it.
 */
function convertResponsesInput(input, instructions, compact = false) {
  let system = instructions || undefined;

  let items;
  if (typeof input === "string") {
    items = [{ type: "message", role: "user", content: input }];
  } else if (Array.isArray(input)) {
    items = input;
  } else {
    items = [];
  }

  // call_id → toolName (tool-result parts need the name in v5)
  const toolNameById = new Map();
  for (const it of items) {
    if ((it?.type === "function_call" || it?.type === "custom_tool_call") && it.call_id && it.name) {
      toolNameById.set(it.call_id, it.name);
    }
  }

  const flatten = (content) => {
    if (content === null || content === undefined) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter((p) => (p.type === "input_text" || p.type === "output_text" || p.type === "text") && p.text)
        .map((p) => p.text)
        .join("\n");
    }
    return String(content);
  };

  // Extract AI SDK media parts (both are v7 file parts) from Responses content.
  // Responses formats:
  //   image: { type:"input_image", image_url:"https://...|data:..." }
  //          (image_url is a plain string; some clients nest it as { url })
  //   file:  { type:"input_file", file_data:"data:application/pdf;base64,...",
  //            filename, file_url? } — Codex/OpenAI clients send PDFs this way.
  // A file part with mediaType application/pdf (or text/*) is mapped back into an
  // Anthropic document / OpenAI file block by the AI SDK, so PDFs round-trip.
  const mediaParts = (content) => {
    if (!Array.isArray(content)) return [];
    const parts = [];
    for (const p of content) {
      if (p.type === "input_image") {
        const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
        if (url) parts.push(imageFilePart(url));
      } else if (p.type === "input_file") {
        // Prefer inline base64 (file_data), fall back to a remote URL (file_url).
        const data = p.file_data || p.file_url || p.fileData;
        if (data) {
          // Derive mediaType from a data URL prefix, else assume PDF (the common case).
          const m = typeof data === "string" && data.startsWith("data:") ? data.slice(5, data.indexOf(";")) : null;
          parts.push(filePart(data, m, "application/pdf", p.filename));
        }
      }
    }
    return parts;
  };

  const out = [];
  let pendingToolCalls = [];
  let pendingReasoning = []; // reasoning parts buffered until the assistant turn they precede
  const flushToolCalls = () => {
    if (pendingToolCalls.length) {
      out.push({ role: "assistant", content: [...pendingReasoning, ...pendingToolCalls] });
      pendingReasoning = [];
      pendingToolCalls = [];
    }
  };

  for (const it of items) {
    if (!it) continue;
    const type = it.type || (it.role ? "message" : null);
    if (!type) continue;

    // Codex compaction sentinel — the caller strips it and appends the summary
    // prompt separately, so treat it as a no-op here (defensive).
    if (type === COMPACTION_TRIGGER_TYPE) continue;

    // A compaction summary item Codex resends on subsequent turns. Its summary
    // lives in encrypted_content (our own envelope); decode it and make it a
    // Claude-visible user message so the model keeps the compacted context.
    if (COMPACTION_ITEM_TYPES.has(type)) {
      flushToolCalls();
      const summary = decodeCompactionSummary(it.encrypted_content || it.encryptedContent);
      if (summary) {
        out.push({ role: "user", content: `[Summary of prior conversation]\n${summary}` });
      }
      continue;
    }

    if (type === "function_call") {
      let parsed = {};
      try {
        parsed = typeof it.arguments === "string" ? JSON.parse(it.arguments || "{}") : (it.arguments || {});
      } catch { parsed = {}; }
      pendingToolCalls.push({
        type: "tool-call",
        toolCallId: it.call_id || it.id || `call_${randomId().slice(0, 8)}`,
        toolName: it.name,
        input: parsed,
      });
      continue;
    }

    // Codex custom (freeform) tool call, e.g. apply_patch. Its `input` is raw
    // text; wrap it under CUSTOM_TOOL_INPUT_KEY to match the function-tool schema
    // we substituted in normalizeResponsesTools so the upstream round-trips it.
    if (type === "custom_tool_call") {
      pendingToolCalls.push({
        type: "tool-call",
        toolCallId: it.call_id || it.id || `call_${randomId().slice(0, 8)}`,
        toolName: it.name,
        input: { [CUSTOM_TOOL_INPUT_KEY]: typeof it.input === "string" ? it.input : String(it.input ?? "") },
      });
      continue;
    }

    // Reasoning item echoed back by the client (Codex resends prior reasoning so
    // store:false reasoning models can validate their chain-of-thought). Buffer it
    // and prepend it to the assistant turn it precedes, carrying the OpenAI item id
    // + encrypted content so the upstream accepts the continuation.
    if (type === "reasoning") {
      const summaryText = Array.isArray(it.summary)
        ? it.summary.filter((s) => (s?.type === "summary_text" || s?.type === "text") && s.text).map((s) => s.text).join("\n")
        : "";
      const contentText = Array.isArray(it.content)
        ? it.content.filter((s) => (s?.type === "reasoning_text" || s?.type === "text") && s.text).map((s) => s.text).join("\n")
        : "";
      const enc = it.encrypted_content || it.encryptedContent;
      const itemId = it.id;
      pendingReasoning.push({
        type: "reasoning",
        text: contentText || summaryText || "",
        ...((enc || itemId) && {
          providerOptions: { openai: { ...(itemId && { itemId }), ...(enc && { reasoningEncryptedContent: enc }) } },
        }),
      });
      continue;
    }

    // Any non-function_call item ends the pending assistant tool-call turn.
    flushToolCalls();

    if (type === "function_call_output" || type === "custom_tool_call_output") {
      const callId = it.call_id;
      if (!callId) continue;
      out.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: callId,
          toolName: toolNameById.get(callId) || "unknown",
          output: { type: "text", value: flatten(it.output) },
        }],
      });
      continue;
    }

    if (type === "message") {
      const role = it.role;
      const text = flatten(it.content);
      if (role === "system" || role === "developer") {
        if (text) system = system ? `${system}\n\n${text}` : text;
      } else if (role === "assistant") {
        // Prepend any buffered reasoning so it rides in the same assistant turn,
        // before the text (the order the upstream validates).
        if (pendingReasoning.length) {
          const parts = [...pendingReasoning];
          if (text) parts.push({ type: "text", text });
          pendingReasoning = [];
          if (parts.length) out.push({ role: "assistant", content: parts });
        } else if (text) {
          out.push({ role: "assistant", content: text });
        }
      } else {
        // user: preserve images + files alongside text.
        const media = mediaParts(it.content);
        if (media.length > 0) {
          const parts = [];
          if (text) parts.push({ type: "text", text });
          parts.push(...media);
          out.push({ role: "user", content: parts });
        } else if (text) {
          out.push({ role: "user", content: text });
        }
      }
      continue;
    }
  }
  flushToolCalls();

  // For a compaction turn, replace Codex's sentinel with an explicit
  // summarization instruction as the final user message.
  if (compact) {
    out.push({ role: "user", content: COMPACTION_SUMMARY_PROMPT });
  }

  // Merge consecutive tool messages into one tool turn.
  const merged = [];
  for (const msg of out) {
    const last = merged[merged.length - 1];
    if (msg.role === "tool" && last && last.role === "tool") {
      last.content.push(...msg.content);
    } else {
      merged.push(msg);
    }
  }

  return { system, messages: merged };
}

async function handleResponsesSync(res, reqModel, genConfig, t0, keyInfo, customTools = new Set()) {
  const { key, keyIndex } = keyInfo;
  const result = await generateText(genConfig);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const usage = extractUsage(result.usage, result.providerMetadata);
  const cost = recordUsage(key, usage, reqModel, result.providerMetadata);

  const text = result.text || "";
  const toolCalls = result.toolCalls || [];
  logRequest({ proto: "resp", model: reqModel, tokens: usage.total, ms: Date.now() - t0,
    keyLabel: keyLabel(key), tools: toolCalls.length, ...cost, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

  const output = [];
  // Reasoning items come first in Responses output. Emit one reasoning item per
  // upstream reasoning block, carrying its summary text + (for store:false clients
  // like Codex) the encrypted content & item id so the next turn can echo it back.
  const reasoningBlocks = Array.isArray(result.reasoning) ? result.reasoning : [];
  for (const r of reasoningBlocks) {
    const om = r.providerMetadata?.openai || {};
    const rtext = r.text || "";
    if (!rtext && !om.reasoningEncryptedContent) continue;
    output.push({
      type: "reasoning",
      id: om.itemId || `rs_${randomId()}`,
      summary: rtext ? [{ type: "summary_text", text: rtext }] : [],
      ...(om.reasoningEncryptedContent && { encrypted_content: om.reasoningEncryptedContent }),
    });
  }
  if (text) {
    output.push({
      type: "message",
      id: `msg_${randomId()}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const tc of toolCalls) {
    // A custom (freeform) tool must round-trip back to Codex as a custom_tool_call
    // whose `input` is the raw payload — not a function_call with JSON arguments.
    if (customTools.has(tc.toolName)) {
      output.push({
        type: "custom_tool_call",
        id: `ctc_${randomId()}`,
        call_id: tc.toolCallId || `call_${randomId().slice(0, 8)}`,
        name: tc.toolName,
        input: customToolInput(tc.input),
        status: "completed",
      });
      continue;
    }
    output.push({
      type: "function_call",
      id: `fc_${randomId()}`,
      call_id: tc.toolCallId || `call_${randomId().slice(0, 8)}`,
      name: tc.toolName,
      arguments: typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input || {}),
      status: "completed",
    });
  }

  const serviceTier = result.providerMetadata?.openai?.serviceTier;
  const response = {
    id: `resp_${randomId()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: reqModel,
    output,
    output_text: text,
    ...(serviceTier && { service_tier: serviceTier }),
    usage: {
      input_tokens: usage.prompt,
      input_tokens_details: { cached_tokens: usage.cacheRead || 0 },
      output_tokens: usage.completion,
      total_tokens: usage.total,
    },
  };
  res.set("x-key-index", String(keyIndex));
  res.json(response);
}

async function handleResponsesStream(res, reqModel, genConfig, t0, keyInfo, customTools = new Set()) {
  const { key, keyIndex } = keyInfo;
  let headersWritten = false;
  const writeHeaders = () => {
    if (headersWritten) return;
    headersWritten = true;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "x-key-index": String(keyIndex),
    });
  };

  const respId = `resp_${randomId()}`;
  const created = Math.floor(Date.now() / 1000);
  let seq = 0;
  const sendEvent = (type, data) => {
    writeHeaders();
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data, sequence_number: seq++ })}\n\n`);
  };

  const baseResponse = (status, output = []) => ({
    id: respId,
    object: "response",
    created_at: created,
    status,
    model: reqModel,
    output,
    usage: null,
  });

  let firstByte = true;
  let outputIndex = 0;

  // Lifecycle-start events (response.created + response.in_progress) are deferred
  // until the first real upstream part arrives. Emitting them eagerly would
  // writeHead(200) before any byte, defeating streamWithFailover on a pre-first-byte
  // key-level error (e.g. 402 credits_exhausted). Mirrors the openai/anthropic streams.
  let lifecycleStarted = false;
  const emitLifecycleStart = () => {
    if (lifecycleStarted) return;
    lifecycleStarted = true;
    sendEvent("response.created", { response: baseResponse("in_progress") });
    sendEvent("response.in_progress", { response: baseResponse("in_progress") });
  };

  // text item state
  let textItemId = null;
  let textOutputIndex = null;
  let textAccumulated = "";

  const startTextItem = () => {
    finalizeAllReasoning();
    textItemId = `msg_${randomId()}`;
    textOutputIndex = outputIndex++;
    textAccumulated = "";
    sendEvent("response.output_item.added", {
      output_index: textOutputIndex,
      item: { type: "message", id: textItemId, status: "in_progress", role: "assistant", content: [] },
    });
    sendEvent("response.content_part.added", {
      item_id: textItemId, output_index: textOutputIndex, content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  };
  const endTextItem = () => {
    sendEvent("response.output_text.done", {
      item_id: textItemId, output_index: textOutputIndex, content_index: 0, text: textAccumulated,
    });
    sendEvent("response.content_part.done", {
      item_id: textItemId, output_index: textOutputIndex, content_index: 0,
      part: { type: "output_text", text: textAccumulated, annotations: [] },
    });
    const msgItem = {
      type: "message", id: textItemId, status: "completed", role: "assistant",
      content: [{ type: "output_text", text: textAccumulated, annotations: [] }],
    };
    sendEvent("response.output_item.done", { output_index: textOutputIndex, item: msgItem });
    finalOutput.push(msgItem);
    textItemId = null;
    textOutputIndex = null;
  };

  // tool item state: AI SDK part id → { itemId, callId, outputIndex, toolName, args }
  const toolParts = new Map();
  const finalOutput = [];

  // reasoning item state.
  //
  // One upstream reasoning item can span MULTIPLE summary parts. For an
  // OpenAI-family reasoning model, the AI SDK surfaces each summary part as a
  // SEPARATE fullStream reasoning part whose id is `${itemId}:${summaryIndex}`
  // but whose providerMetadata.openai.itemId is the SAME shared itemId. We must
  // therefore coalesce every part sharing an itemId into ONE Responses output
  // item — a single output_item.added / single output_item.done with multiple
  // summary_index entries — and close the item only after ALL its parts ended.
  //
  // Emitting output_item.added/done once PER part (keyed by AI SDK part id, as
  // before) re-uses the same item_id across items; the client parser
  // (@ai-sdk/openai responses) deletes its activeReasoning[item_id] on the first
  // output_item.done, then crashes on the next reasoning_summary_part.done with
  // "undefined is not an object (evaluating 'activeReasoning[item_id].summaryParts')".
  //
  // Codex renders the thinking stream from response.reasoning_summary_text.delta;
  // the encrypted_content (store:false) lets the next turn echo the chain-of-thought.
  const reasoningItems = new Map(); // oaiId → { itemId, outputIndex, enc, parts:Map<partId,part>, finalized }
  const reasoningPartLookup = new Map(); // AI SDK part id → { item, part }
  const getOrStartReasoningPart = (partId, pm) => {
    const existing = reasoningPartLookup.get(partId);
    if (existing) return existing;
    const om = pm?.openai || {};
    const oaiItemId = typeof om.itemId === "string" && om.itemId ? om.itemId : "";
    const oaiId = oaiItemId || `__solo_${partId}`;
    let item = reasoningItems.get(oaiId);
    if (!item) {
      item = {
        itemId: oaiItemId || `rs_${randomId()}`,
        outputIndex: outputIndex++,
        enc: om.reasoningEncryptedContent || "",
        parts: new Map(),
        finalized: false,
      };
      reasoningItems.set(oaiId, item);
      sendEvent("response.output_item.added", {
        output_index: item.outputIndex,
        item: { type: "reasoning", id: item.itemId, summary: [], ...(item.enc && { encrypted_content: item.enc }) },
      });
    }
    const part = { summaryIndex: item.parts.size, text: "", ended: false };
    item.parts.set(partId, part);
    const rec = { item, part };
    reasoningPartLookup.set(partId, rec);
    sendEvent("response.reasoning_summary_part.added", {
      item_id: item.itemId, output_index: item.outputIndex, summary_index: part.summaryIndex,
      part: { type: "summary_text", text: "" },
    });
    return rec;
  };
  const closeReasoningPart = (item, part) => {
    if (part.ended) return;
    part.ended = true;
    sendEvent("response.reasoning_summary_text.done", {
      item_id: item.itemId, output_index: item.outputIndex, summary_index: part.summaryIndex, text: part.text,
    });
    sendEvent("response.reasoning_summary_part.done", {
      item_id: item.itemId, output_index: item.outputIndex, summary_index: part.summaryIndex,
      part: { type: "summary_text", text: part.text },
    });
  };
  const endReasoningPart = (partId, pm) => {
    const rec = reasoningPartLookup.get(partId);
    if (!rec) return;
    if (pm?.openai?.reasoningEncryptedContent) rec.item.enc = pm.openai.reasoningEncryptedContent;
    closeReasoningPart(rec.item, rec.part);
  };
  // Close a reasoning item: flush any still-open parts, then emit a SINGLE
  // output_item.done carrying every summary part. Called when a non-reasoning
  // item starts (reasoning always precedes message/tool output) and as an
  // end-of-stream safety net.
  const finalizeReasoningItem = (item) => {
    if (item.finalized) return;
    item.finalized = true;
    const parts = [...item.parts.values()].sort((a, b) => a.summaryIndex - b.summaryIndex);
    for (const part of parts) closeReasoningPart(item, part);
    const rItem = {
      type: "reasoning", id: item.itemId,
      summary: parts.filter((p) => p.text).map((p) => ({ type: "summary_text", text: p.text })),
      ...(item.enc && { encrypted_content: item.enc }),
    };
    sendEvent("response.output_item.done", { output_index: item.outputIndex, item: rItem });
    finalOutput.push(rItem);
  };
  const finalizeAllReasoning = () => {
    for (const item of reasoningItems.values()) finalizeReasoningItem(item);
  };
  // Close a tool-call item: emit arguments.done + output_item.done. Driven by
  // the upstream tool-input-end; also used by the end-of-stream safety net so a
  // truncated stream can't leave a function_call item open (no .done events),
  // which would make strict Responses clients hang on an unterminated tool call.
  const endToolItem = (partId) => {
    const info = toolParts.get(partId);
    if (!info) return;
    // Custom (freeform) tool, e.g. apply_patch: unwrap the payload and close with
    // custom_tool_call_input.* + a custom_tool_call item. The upstream streamed
    // JSON args ({"input":"..."}), so the inner text is only known once complete —
    // we emit it as a single input delta rather than incrementally.
    if (info.isCustom) {
      const inputText = customToolInput(info.args);
      sendEvent("response.custom_tool_call_input.delta", {
        item_id: info.itemId, output_index: info.outputIndex, delta: inputText,
      });
      sendEvent("response.custom_tool_call_input.done", {
        item_id: info.itemId, output_index: info.outputIndex, input: inputText,
      });
      const ctcItem = {
        type: "custom_tool_call", id: info.itemId, call_id: info.callId,
        name: info.toolName, input: inputText, status: "completed",
      };
      sendEvent("response.output_item.done", { output_index: info.outputIndex, item: ctcItem });
      finalOutput.push(ctcItem);
      toolParts.delete(partId);
      return;
    }
    sendEvent("response.function_call_arguments.done", {
      item_id: info.itemId, output_index: info.outputIndex, arguments: info.args,
    });
    const fcItem = {
      type: "function_call", id: info.itemId, call_id: info.callId,
      name: info.toolName, arguments: info.args, status: "completed",
    };
    sendEvent("response.output_item.done", { output_index: info.outputIndex, item: fcItem });
    finalOutput.push(fcItem);
    toolParts.delete(partId);
  };

  let stopKeepAlive = () => {};
  try {
    const streamResult = streamText(genConfig);
    // Keep the connection alive through a slow first token (see startSseKeepAlive).
    stopKeepAlive = startSseKeepAlive(res, () => { writeHeaders(); res.write(": ping\n\n"); });

    for await (const part of streamResult.fullStream) {
      const ptype = part.type;
      // Upstream failures arrive as an "error" part. Re-throw before any byte so
      // streamWithFailover can switch keys (e.g. 402 credits_exhausted).
      if (ptype === "error") {
        if (!headersWritten) throw part.error;
        const ue = extractUpstreamError(part.error);
        logRequestError({ proto: "resp", status: ue.status, code: ue.code, message: ue.message, keyLabel: keyLabel(key), action: "流中断" });
        sendEvent("error", { code: "api_error", message: clientErrorMessage(ue.status, ue.code, ue.message) });
        continue;
      }
      if (firstByte && (ptype === "text-start" || ptype === "text-delta" || ptype === "tool-input-start" || ptype === "reasoning-start" || ptype === "reasoning-delta")) {
        firstByte = false;
        stopKeepAlive();
        emitLifecycleStart();
        debugLog(`resp first-byte ${reqModel} ${((Date.now() - t0) / 1000).toFixed(2)}s`);
      }

      if (ptype === "reasoning-start") {
        getOrStartReasoningPart(part.id, part.providerMetadata);
      } else if (ptype === "reasoning-delta") {
        const { item, part: rp } = getOrStartReasoningPart(part.id, part.providerMetadata);
        rp.text += part.text || "";
        sendEvent("response.reasoning_summary_text.delta", {
          item_id: item.itemId, output_index: item.outputIndex, summary_index: rp.summaryIndex, delta: part.text || "",
        });
      } else if (ptype === "reasoning-end") {
        endReasoningPart(part.id, part.providerMetadata);
      } else if (ptype === "text-start") {
        if (textItemId === null) startTextItem();
      } else if (ptype === "text-delta") {
        if (textItemId === null) startTextItem();
        textAccumulated += part.text || "";
        sendEvent("response.output_text.delta", {
          item_id: textItemId, output_index: textOutputIndex, content_index: 0, delta: part.text || "",
        });
      } else if (ptype === "text-end") {
        if (textItemId !== null) endTextItem();
      } else if (ptype === "tool-input-start") {
        finalizeAllReasoning();
        const oi = outputIndex++;
        const isCustom = customTools.has(part.toolName);
        const itemId = `${isCustom ? "ctc" : "fc"}_${randomId()}`;
        const callId = part.id || `call_${randomId().slice(0, 8)}`;
        toolParts.set(part.id, { itemId, callId, outputIndex: oi, toolName: part.toolName, args: "", isCustom });
        sendEvent("response.output_item.added", {
          output_index: oi,
          item: isCustom
            ? { type: "custom_tool_call", id: itemId, call_id: callId, name: part.toolName, input: "", status: "in_progress" }
            : { type: "function_call", id: itemId, call_id: callId, name: part.toolName, arguments: "", status: "in_progress" },
        });
      } else if (ptype === "tool-input-delta") {
        const info = toolParts.get(part.id);
        if (info) {
          info.args += part.delta || "";
          // Custom tools stream JSON args ({"input":"..."}); the freeform payload
          // is only meaningful once whole, so defer emitting it until tool-input-end.
          if (!info.isCustom) {
            sendEvent("response.function_call_arguments.delta", {
              item_id: info.itemId, output_index: info.outputIndex, delta: part.delta || "",
            });
          }
        }
      } else if (ptype === "tool-input-end") {
        endToolItem(part.id);
      }
    }

    stopKeepAlive();
    // If the upstream produced no parts at all (empty stream, no error), the
    // lifecycle-start events were never sent — emit them now so response.completed
    // isn't the client's first sight of the response.
    emitLifecycleStart();

    // Defensive: close any unterminated reasoning / text / tool items so a
    // truncated upstream stream can't leave an item open without its .done
    // events (strict clients hang on an unterminated item).
    for (const item of reasoningItems.values()) finalizeReasoningItem(item);
    if (textItemId !== null) endTextItem();
    for (const pid of [...toolParts.keys()]) endToolItem(pid);

    const providerMeta = await streamResult.providerMetadata;
    const usage = extractUsage(await streamResult.usage, providerMeta);
    const cost = recordUsage(key, usage, reqModel, providerMeta);
    const serviceTier = providerMeta?.openai?.serviceTier;
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    logRequest({ proto: "resp", model: reqModel, tokens: usage.total, ms: Date.now() - t0,
      keyLabel: keyLabel(key), tools: toolParts.size, stream: true, ...cost, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

    const completed = {
      ...baseResponse("completed", finalOutput),
      output_text: finalOutput.filter((i) => i.type === "message")
        .map((i) => i.content.map((c) => c.text).join("")).join(""),
      ...(serviceTier && { service_tier: serviceTier }),
      usage: {
        input_tokens: usage.prompt,
        input_tokens_details: { cached_tokens: usage.cacheRead || 0 },
        output_tokens: usage.completion,
        total_tokens: usage.total,
      },
    };
    sendEvent("response.completed", { response: completed });
    res.end();
  } catch (e) {
    stopKeepAlive();
    if (isAbortError(e) || res.destroyed) { if (!headersWritten) throw e; return; }
    const { status, message, code } = extractUpstreamError(e);
    logRequestError({ proto: "resp", status, code, message, keyLabel: keyLabel(key) });
    if (!headersWritten) throw e;
    if (!res.writableEnded) {
      sendEvent("error", { code: code || String(status), message: clientErrorMessage(status, code, message) });
      res.end();
    }
  }
}

// Codex compaction (sync): collect the model's summary text, then emit a single
// compaction_summary output item carrying it in our encrypted_content envelope.
async function handleCompactionSync(res, reqModel, genConfig, t0, keyInfo) {
  const { key, keyIndex } = keyInfo;
  const result = await generateText(genConfig);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const usage = extractUsage(result.usage, result.providerMetadata);
  const cost = recordUsage(key, usage, reqModel, result.providerMetadata);

  const summary = result.text || "";
  logRequest({ proto: "cmpt", model: reqModel, tokens: usage.total, ms: Date.now() - t0, keyLabel: keyLabel(key), stop: `${summary.length}ch`, ...cost, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

  const compactionItem = {
    type: "compaction_summary",
    id: `cmp_${randomId()}`,
    encrypted_content: encodeCompactionSummary(summary),
  };
  const response = {
    id: `resp_${randomId()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: reqModel,
    output: [compactionItem],
    output_text: "",
    usage: {
      input_tokens: usage.prompt,
      input_tokens_details: { cached_tokens: usage.cacheRead || 0 },
      output_tokens: usage.completion,
      total_tokens: usage.total,
    },
  };
  res.set("x-key-index", String(keyIndex));
  res.json(response);
}

// Codex compaction (stream): stream the summary text from the upstream so a
// failover on a pre-first-byte key error still works, but emit ONLY a single
// compaction_summary output item (no message/reasoning items — Codex requires
// exactly one compaction item and ignores the rest).
async function handleCompactionStream(res, reqModel, genConfig, t0, keyInfo) {
  const { key, keyIndex } = keyInfo;
  let headersWritten = false;
  const writeHeaders = () => {
    if (headersWritten) return;
    headersWritten = true;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "x-key-index": String(keyIndex),
    });
  };

  const respId = `resp_${randomId()}`;
  const created = Math.floor(Date.now() / 1000);
  let seq = 0;
  const sendEvent = (type, data) => {
    writeHeaders();
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data, sequence_number: seq++ })}\n\n`);
  };
  const baseResponse = (status, output = []) => ({
    id: respId, object: "response", created_at: created, status, model: reqModel, output, usage: null,
  });

  let summary = "";
  let lifecycleStarted = false;

  let stopKeepAlive = () => {};
  try {
    const streamResult = streamText(genConfig);
    // Keep the connection alive through a slow first token (see startSseKeepAlive).
    stopKeepAlive = startSseKeepAlive(res, () => { writeHeaders(); res.write(": ping\n\n"); });
    for await (const part of streamResult.fullStream) {
      const ptype = part.type;
      if (ptype === "error") {
        if (!headersWritten) throw part.error; // pre-first-byte → let streamWithFailover switch keys
        const ue = extractUpstreamError(part.error);
        logRequestError({ proto: "cmpt", status: ue.status, code: ue.code, message: ue.message, keyLabel: keyLabel(key), action: "流中断" });
        sendEvent("error", { code: "api_error", message: clientErrorMessage(ue.status, ue.code, ue.message) });
        continue;
      }
      if (!lifecycleStarted && (ptype === "text-start" || ptype === "text-delta" || ptype === "reasoning-start" || ptype === "reasoning-delta")) {
        lifecycleStarted = true;
        stopKeepAlive();
        sendEvent("response.created", { response: baseResponse("in_progress") });
        sendEvent("response.in_progress", { response: baseResponse("in_progress") });
        debugLog(`cmpt first-byte ${reqModel} ${((Date.now() - t0) / 1000).toFixed(2)}s`);
      }
      // Accumulate the summary; ignore reasoning (not part of the compaction item).
      if (ptype === "text-delta") summary += part.text || "";
    }

    stopKeepAlive();
    if (!lifecycleStarted) {
      lifecycleStarted = true;
      sendEvent("response.created", { response: baseResponse("in_progress") });
      sendEvent("response.in_progress", { response: baseResponse("in_progress") });
    }

    const providerMeta = await streamResult.providerMetadata;
    const usage = extractUsage(await streamResult.usage, providerMeta);
    const cost = recordUsage(key, usage, reqModel, providerMeta);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    logRequest({ proto: "cmpt", model: reqModel, tokens: usage.total, ms: Date.now() - t0, keyLabel: keyLabel(key), stop: `${summary.length}ch`, stream: true, ...cost, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

    const compactionItem = {
      type: "compaction_summary",
      id: `cmp_${randomId()}`,
      encrypted_content: encodeCompactionSummary(summary),
    };
    // Codex's collect_compaction_output() only reads response.output_item.done + completed.
    sendEvent("response.output_item.added", { output_index: 0, item: compactionItem });
    sendEvent("response.output_item.done", { output_index: 0, item: compactionItem });

    const completed = {
      ...baseResponse("completed", [compactionItem]),
      output_text: "",
      usage: {
        input_tokens: usage.prompt,
        input_tokens_details: { cached_tokens: usage.cacheRead || 0 },
        output_tokens: usage.completion,
        total_tokens: usage.total,
      },
    };
    sendEvent("response.completed", { response: completed });
    res.end();
  } catch (e) {
    stopKeepAlive();
    if (isAbortError(e) || res.destroyed) { if (!headersWritten) throw e; return; }
    const { status, message, code } = extractUpstreamError(e);
    logRequestError({ proto: "cmpt", status, code, message, keyLabel: keyLabel(key) });
    if (!headersWritten) throw e;
    if (!res.writableEnded) {
      sendEvent("error", { code: code || String(status), message: clientErrorMessage(status, code, message) });
      res.end();
    }
  }
}

export function registerResponsesRoutes(app) {
  // Shared handler for the normal Responses endpoint AND Codex's dedicated remote
  // compaction endpoint. `forceCompaction` makes /v1/responses/compact always run
  // the summarize→single-compaction-item path, regardless of the input items.
  const handleResponses = (forceCompaction) => async (req, res) => {
    const body = req.body || {};
    const reqModel = body.model || "claude-sonnet-4-20250514";
    const gatewayModel = resolveModel(reqModel);
    const stream = !!body.stream;
    const sessionId = getSessionId(req);

    // Codex remote compaction: either the input array ends with a
    // compaction_trigger (v2 inline), or the client POSTs to the dedicated
    // /v1/responses/compact route (forceCompaction). Both swap the tail for a
    // summarization prompt and emit a single compaction output item.
    const isCompaction = forceCompaction || hasCompactionTrigger(body.input);
    const { system, messages: aiMessages } = convertResponsesInput(body.input, body.instructions, isCompaction);

    if (aiMessages.length === 0) {
      return res.status(400).json({
        error: { message: "input is required", type: "invalid_request_error", code: 400 },
      });
    }

    // Responses tools are flat ({type,name,description,parameters}); convertOpenAITools handles both shapes.
    // Codex custom (freeform) tools like apply_patch carry no parameters — adapt them
    // to function tools with an `input` string first, and remember their names so the
    // response path re-emits them as custom_tool_call items.
    // A compaction turn must not call tools — the model should output only the
    // summary text, so drop tools/tool_choice entirely for it.
    const { tools: normalizedTools, customToolNames } = normalizeResponsesTools(body.tools);
    const aiTools = isCompaction ? {} : convertOpenAITools(normalizedTools);
    const aiToolChoice = isCompaction ? undefined : convertResponsesToolChoice(body.tool_choice);
    const hasTools = Object.keys(aiTools).length > 0;
    const maxTokens = body.max_output_tokens || body.max_tokens || undefined;

    // OpenAI provider options passthrough (Codex). Two orthogonal knobs:
    //   reasoning.effort  → reasoningEffort  (minimal/low/medium/high/xhigh; the
    //                       accepted set varies by model — an unsupported value is
    //                       surfaced as the upstream's 400, not silently remapped).
    //   service_tier      → serviceTier      (compute/billing lane, not quality).
    //                       Codex "Fast" sends priority. Filtered to the lanes that
    //                       every model accepts so a stray value can't 400 the
    //                       request. (scale is omitted — it's an enterprise Scale
    //                       Tier some models reject, e.g. gpt-5.5-pro 400s on it.)
    //   reasoning.summary → reasoningSummary (default "auto" so the thinking streams).
    const SERVICE_TIERS = new Set(["auto", "default", "flex", "priority"]);
    const openaiOpts = (() => {
      const o = {};
      const r = body.reasoning;
      if (r && typeof r === "object") {
        if (r.effort) o.reasoningEffort = r.effort;
        o.reasoningSummary = r.summary || "auto";
      }
      const tier = body.service_tier || body.serviceTier;
      if (tier && SERVICE_TIERS.has(tier)) o.serviceTier = tier;
      return Object.keys(o).length ? o : undefined;
    })();

    // Diagnostic: Codex forwards local (stdio) MCP tools as plain function tools
    // in body.tools. Log the raw vs converted counts + any dropped/unsupported
    // entries so a "model never called my MCP tool" report can be pinned to one
    // of: (a) client sent no tools, (b) a tool was dropped here (no name / hosted
    // MCP shape), or (c) tools passed through fine and it's a model-behaviour issue.
    const rawTools = Array.isArray(body.tools) ? body.tools : [];
    if (rawTools.length || hasTools) {
      const convertedNames = Object.keys(aiTools);
      const dropped = rawTools
        .map((t) => ({ name: (t?.function || t)?.name, type: t?.type }))
        .filter((t) => !t.name || !convertedNames.includes(t.name));
      debugLog(
        `resp ${reqModel} tools raw=${rawTools.length} converted=${convertedNames.length}` +
        (convertedNames.length ? ` names=[${convertedNames.join(", ")}]` : "") +
        (customToolNames.size ? ` custom=[${[...customToolNames].join(", ")}]` : "") +
        (dropped.length ? ` DROPPED=${JSON.stringify(dropped)}` : "") +
        (body.tool_choice ? ` tool_choice=${JSON.stringify(body.tool_choice)}` : "")
      );
    }

    if (isCompaction) {
      const via = forceCompaction ? "/compact endpoint" : "compaction_trigger";
      debugLog(`resp ${reqModel} compaction (${via}) → 单条 compaction_summary (stream=${stream})`);
    }

    if (getGatewayCount() === 0) {
      return res.status(503).json({ type: "error", error: { type: "api_error", message: "No upstream API keys available — configure CONTEXT_API_KEY or ACCOUNT_POOL_URL.", code: 503 } });
    }

    const { signal, cleanup } = abortSignalForRequest(res);

    const buildConfig = (gw) => {
      // Prompt caching. manual: fold `system` into a cached system message +
      // mark the tail (cacheControl is Anthropic-specific; other providers
      // ignore it). auto: the gateway inserts breakpoints itself. off: neither.
      const cacheOn = manualCacheEnabled();
      const outMessages = cacheOn ? withCacheBreakpoints(system, aiMessages) : aiMessages;
      const providerOptions = {
        ...(openaiOpts && { openai: openaiOpts }),
        ...gatewayCacheOptions(),
      };
      return {
        model: gw(gatewayModel),
        messages: outMessages,
        ...(cacheOn && { allowSystemInMessages: true }),
        ...(!cacheOn && system && { system }),
        ...(hasTools && { tools: aiTools }),
        ...(aiToolChoice && { toolChoice: aiToolChoice }),
        ...(maxTokens && { maxOutputTokens: maxTokens }),
        ...(body.temperature !== undefined && { temperature: body.temperature }),
        ...(body.top_p !== undefined && { topP: body.top_p }),
        ...(Object.keys(providerOptions).length > 0 && { providerOptions }),
        abortSignal: signal,
        // The SDK's default onError is console.error(error), which dumps the
        // whole nested error object (~40 lines) for a single 402. Our own
        // handlers report the failure with context; keep the raw object at
        // debug level only.
        onError: silenceSdkError("resp"),
      };
    };

    const t0 = Date.now();
    const routeOpts = { drain: isDrainModel(gatewayModel), inputTokens: roughInputTokens(body) };

    try {
      if (stream) {
        await streamWithFailover(res, (entry) =>
          isCompaction
            ? handleCompactionStream(res, reqModel, buildConfig(entry.gw), t0, entry)
            : handleResponsesStream(res, reqModel, buildConfig(entry.gw), t0, entry, customToolNames)
        , sessionId, routeOpts);
      } else {
        await runWithFailover((entry) =>
          isCompaction
            ? handleCompactionSync(res, reqModel, buildConfig(entry.gw), t0, entry)
            : handleResponsesSync(res, reqModel, buildConfig(entry.gw), t0, entry, customToolNames)
        , sessionId, routeOpts);
      }
    } catch (e) {
      if (isAbortError(e) || signal.aborted) {
        debugLog(`resp 客户端断开/超时，已中止上游 (${reqModel})`);
        return;
      }
      const { status, message, code } = extractUpstreamError(e);
      logRequestError({ proto: "resp", status, code, message });
      if (!res.headersSent) {
        res.status(status).json({
          error: { message: clientErrorMessage(status, code, message), type: openaiErrorType(status), code: code || status },
        });
      } else if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ type: "error", code: code || String(status), message: clientErrorMessage(status, code, message) })}\n\n`);
        res.end();
      }
    } finally {
      cleanup();
    }
  };

  app.post("/v1/responses", authMiddleware, handleResponses(false));
  // Codex remote compaction: some Codex builds POST the whole conversation here
  // (instead of appending a compaction_trigger item to /v1/responses) when the
  // context window fills or `/compact` runs. Same summarize→single
  // compaction_summary(encrypted_content) contract; force compaction mode.
  app.post("/v1/responses/compact", authMiddleware, handleResponses(true));
}

import { generateText, streamText, tool, jsonSchema } from "ai";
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
  cacheCreationBlock,
  mapAnthropicStopReason,
  anthropicErrorType,
  anthropicInputTokens,
  estimateInputTokens,
  randomId,
  randomMsgId,
  toAnthropicToolId,
  salvageLeakedToolCalls,
  firstGuardedTagIndex,
  getSessionId,
  roughInputTokens,
  abortSignalForRequest,
  isAbortError,
  startSseKeepAlive,
  filePart,
  imageFilePart,
} from "./util.mjs";
import { logRequest, logRequestError, silenceSdkError, debugLog, logThinkingWarn } from "./core/reqlog.mjs";
import { resolveModel, resolveThinking, manualCacheEnabled, gatewayCacheOptions, withCacheBreakpoints, ENABLE_TURN_GUARD, mergeStopSequences, getModels } from "./config.mjs";

// ---------------------------------------------------------------------------
// Anthropic Messages ↔ AI SDK translation
// ---------------------------------------------------------------------------

/**
 * Build a lookup map: tool_use_id → tool_name from assistant messages.
 * Required so we can reconstruct tool-result messages later.
 */
function buildToolNameMap(anthropicMessages) {
  const map = new Map();
  for (const msg of anthropicMessages) {
    if (msg.role !== "assistant") continue;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (block.type === "tool_use" && block.id && block.name) {
        map.set(block.id, block.name);
      }
    }
  }
  return map;
}

/**
 * Convert an Anthropic image block to an AI SDK v7 file part.
 * Anthropic image source is either:
 *   { type:"base64", media_type:"image/png", data:"<b64>" }
 *   { type:"url", url:"https://..." }
 * Emitted as { type:"file", data, mediaType } — the `image` part type is
 * deprecated in v7 and normalized to exactly this (see util.mjs/fileParts).
 * Returns null if the block can't be interpreted.
 */
function anthropicImageToPart(block) {
  const src = block.source || {};
  if (src.type === "url" && src.url) {
    // No declared type and no bytes to sniff → imageFilePart falls back to the
    // image/* wildcard rather than asserting a subtype we never verified.
    return imageFilePart(src.url, src.media_type || src.mediaType);
  }
  if ((src.type === "base64" || src.data) && src.data) {
    const mediaType = src.media_type || src.mediaType || "image/png";
    // A data URL is the most portable form across AI SDK providers.
    return imageFilePart(`data:${mediaType};base64,${src.data}`, mediaType);
  }
  return null;
}

/**
 * Convert an Anthropic `document` content block into an AI SDK v7 file part.
 * The AI SDK maps a file part with mediaType "application/pdf" (or text/*) back
 * into an Anthropic document block on the wire, so PDFs round-trip losslessly.
 *
 * Anthropic document sources:
 *   { type:"base64",  media_type, data }   — inline PDF / any base64 doc
 *   { type:"url",     url }                — remote PDF
 *   { type:"text",    media_type, data }   — inline plain-text document
 * The `file` (Files API) and `content` (custom) sources are relay-side unsupported
 * (no file passthrough), so they return null and the block is dropped rather than
 * silently corrupting the request.
 */
function anthropicDocumentToPart(block) {
  const src = block.source || {};
  if (src.type === "url" && src.url) {
    return filePart(src.url, src.media_type || src.mediaType, "application/pdf");
  }
  if (src.type === "base64" && src.data) {
    const mediaType = src.media_type || src.mediaType || "application/pdf";
    return filePart(`data:${mediaType};base64,${src.data}`, mediaType, "application/pdf");
  }
  if (src.type === "text" && (src.data || src.text)) {
    // Inline plain-text document: re-encode as a text/plain data URL.
    const mediaType = src.media_type || src.mediaType || "text/plain";
    const b64 = Buffer.from(String(src.data ?? src.text), "utf-8").toString("base64");
    return filePart(`data:${mediaType};base64,${b64}`, mediaType, "text/plain");
  }
  return null;
}

/**
 * Build AI SDK user-content parts from Anthropic content blocks, preserving
 * images alongside text. Returns either a plain string (text-only, the common
 * case) or a parts array when images are present.
 */
function anthropicUserContent(textBlocks, imageBlocks, documentBlocks = []) {
  const imageParts = imageBlocks.map(anthropicImageToPart).filter(Boolean);
  const docParts = documentBlocks.map(anthropicDocumentToPart).filter(Boolean);
  const text = textBlocks.map((b) => b.text || b.content || "").join("\n").trim();

  if (imageParts.length === 0 && docParts.length === 0) {
    return text || null; // text-only (or nothing)
  }
  const parts = [];
  if (text) parts.push({ type: "text", text });
  parts.push(...imageParts);
  parts.push(...docParts);
  return parts;
}

/**
 * Normalize Anthropic tool_result content into a string.
 * Anthropic: content can be string | [{type:"text", text}] | [{type:"image", source:...}]
 * We simplify to a string for the AI SDK.
 */
function normalizeToolResultContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
  }
  return String(content || "");
}

/**
 * Convert Anthropic Messages API request messages into AI SDK ModelMessage[].
 * Also returns the resolved `system` string.
 *
 * @param {Array} anthropicMessages - Anthropic-format messages [{role, content}]
 * @param {string|Array} system - Top-level system field
 * @returns {{ system: string|undefined, messages: Array }}
 */
function convertAnthropicMessages(anthropicMessages, system) {
  // Build tool name lookup from assistant tool_use blocks
  const toolNameMap = buildToolNameMap(anthropicMessages);

  // Resolve system prompt
  let effectiveSystem = undefined;
  if (system) {
    if (typeof system === "string") {
      effectiveSystem = system;
    } else if (Array.isArray(system)) {
      effectiveSystem = system
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n\n");
    }
  }

  const aiMessages = [];

  for (const msg of anthropicMessages) {
    if (!msg.role || !msg.content) continue;
    const content = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content) }];

    if (msg.role === "system") {
      // Inline system messages get merged into the system prompt
      const sysText = content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      effectiveSystem = effectiveSystem ? `${effectiveSystem}\n\n${sysText}` : sysText;
      continue;
    }

    if (msg.role === "user") {
      // Separate text / image / document / tool_result blocks.
      const textBlocks = content.filter((b) => b.type === "text" || (!b.type));
      const imageBlocks = content.filter((b) => b.type === "image");
      const documentBlocks = content.filter((b) => b.type === "document");
      const toolResultBlocks = content.filter((b) => b.type === "tool_result");

      // Emit a tool message for tool_result blocks FIRST (if any).
      // Anthropic/Claude clients often pack tool_result + follow-up text into a
      // single user message. The AI SDK / Anthropic wire format requires every
      // tool_result to come *immediately after* its assistant tool_use; emitting
      // the user-text first would wedge a user message in between and trigger
      // "tool_use ids were found without tool_result blocks immediately after".
      if (toolResultBlocks.length > 0) {
        const toolResultParts = toolResultBlocks.map((block) => {
          const toolName = toolNameMap.get(block.tool_use_id) || "unknown";
          const text = normalizeToolResultContent(block.content);
          return {
            type: "tool-result",
            toolCallId: block.tool_use_id,
            toolName,
            output: block.is_error
              ? { type: "error-text", value: text }
              : { type: "text", value: text },
          };
        });
        aiMessages.push({ role: "tool", content: toolResultParts });
      }

      // Emit a user message for text + image + document blocks (after tool results).
      const userContent = anthropicUserContent(textBlocks, imageBlocks, documentBlocks);
      if (userContent) {
        aiMessages.push({ role: "user", content: userContent });
      }
      continue;
    }

    if (msg.role === "assistant") {
      // Convert content blocks to AI SDK assistant content
      const parts = [];
      for (const block of content) {
        if (block.type === "thinking") {
          // Carry the thinking text + signature back so the upstream validates
          // the multi-turn extended-thinking history.
          parts.push({
            type: "reasoning",
            text: block.thinking || "",
            ...(block.signature && {
              providerOptions: { anthropic: { signature: block.signature } },
            }),
          });
        } else if (block.type === "redacted_thinking") {
          parts.push({
            type: "reasoning",
            text: "",
            providerOptions: { anthropic: { redactedData: block.data } },
          });
        } else if (block.type === "text") {
          parts.push({ type: "text", text: block.text || "" });
        } else if (block.type === "tool_use") {
          parts.push({
            type: "tool-call",
            toolCallId: block.id,
            toolName: block.name,
            input: block.input || {},
          });
        }
      }
      if (parts.length > 0) {
        aiMessages.push({ role: "assistant", content: parts });
      }
      continue;
    }

    // Fallback: treat unknown role as user
    const text = content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (text) {
      aiMessages.push({ role: "user", content: text });
    }
  }

  return { system: effectiveSystem, messages: aiMessages };
}

/**
 * Convert AI SDK tool calls to Anthropic tool_use content blocks.
 */
function toolCallsToAnthropicBlocks(toolCalls) {
  return toolCalls.map((tc) => ({
    type: "tool_use",
    id: toAnthropicToolId(tc.toolCallId),
    name: tc.toolName,
    input: tc.input || {},
  }));
}

/**
 * Convert an Anthropic tools array into an AI SDK v7 ToolSet (Record<name, Tool>).
 *
 * Two things AI SDK v7 requires that differ from the Anthropic wire format / SDK v4:
 *   1. `tools` must be an OBJECT keyed by tool name — not an array. The SDK derives the
 *      tool name from the record key (Object.entries(tools)); an array would name every
 *      tool "0", "1", ... and break tool calling on the way out and back.
 *   2. each tool's schema goes in `inputSchema` (v4 used `parameters`). Passing the wrong
 *      key leaves inputSchema undefined, which serializes to a schema with no `type` and
 *      makes the gateway reject the request with:
 *        tools.0.custom.input_schema.type: Field required
 *
 * @returns {Record<string, import("ai").Tool>} ToolSet (empty object when no tools)
 */
function convertAnthropicTools(anthropicTools) {
  if (!anthropicTools || !Array.isArray(anthropicTools) || anthropicTools.length === 0) {
    return {};
  }
  const toolSet = {};
  for (const t of anthropicTools) {
    if (!t || !t.name) continue;
    // Ensure input_schema is a valid JSON Schema object. The gateway validates
    // custom.input_schema.type and rejects schemas missing "type". Claude Code tools
    // with no parameters often send an empty {} or omit input_schema entirely.
    const params = (t.input_schema && typeof t.input_schema === "object" && !Array.isArray(t.input_schema))
      ? { ...t.input_schema }
      : {};
    if (!params.type) {
      params.type = "object";
    }
    if (params.type === "object" && !params.properties) {
      params.properties = {};
    }
    toolSet[t.name] = tool({
      description: t.description || `Call the ${t.name} function`,
      inputSchema: jsonSchema(params),
    });
  }
  return toolSet;
}

/**
 * Convert Anthropic tool_choice to AI SDK toolChoice.
 */
function convertToolChoice(toolChoice) {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === "string") {
    const map = { auto: "auto", any: "required", none: "none" };
    return map[toolChoice] || "auto";
  }
  if (toolChoice.type === "tool" && toolChoice.name) {
    return { type: "tool", toolName: toolChoice.name };
  }
  if (toolChoice.type === "any") return "required";
  if (toolChoice.type === "none") return "none";
  return "auto";
}

/**
 * Warn when the upstream billed for thinking but returned no visible text.
 *
 * The upstream sometimes returns a reasoning block containing ONLY a signature
 * — `text` is empty — while still charging `thinking_tokens`. The client asked
 * for thinking, pays for it, and sees nothing.
 *
 * Observed most often when the task is small enough that the model barely
 * thinks: `17*23` on opus-4.8 spends ~35 thinking tokens and returns no
 * summary, while a genuinely hard prompt on the same model returns several
 * thousand characters. So this is NOT a per-model defect — treat it as "not
 * enough thinking happened to be worth summarising", not as a broken model.
 *
 * We forward it as-is (fabricating a placeholder would put words in the model's
 * mouth) but log it, because otherwise the only symptom is a silently missing
 * thinking block that looks like a relay bug.
 */
function warnEmptyThinking(reasoning, gatewayModel, providerMetadata) {
  if (!Array.isArray(reasoning) || reasoning.length === 0) return;
  if (reasoning.some((r) => r?.text)) return; // some visible reasoning came back
  const thinkingTokens =
    providerMetadata?.anthropic?.usage?.output_tokens_details?.thinking_tokens ?? 0;
  if (thinkingTokens <= 0) return; // nothing was billed — nothing to flag
  logThinkingWarn(
    `${shortId(gatewayModel)} 计费 ${thinkingTokens} thinking tokens 但无可见思考内容（客户端不会收到 thinking 块）`,
  );
}

/** "anthropic/claude-opus-5" → "claude-opus-5", matching the request lines. */
function shortId(id) {
  const s = String(id || "?");
  const i = s.indexOf("/");
  return i === -1 ? s : s.slice(i + 1);
}

// ---------------------------------------------------------------------------
// Anthropic sync (non-streaming) response
// ---------------------------------------------------------------------------

async function handleAnthropicSync(_req, res, claudeModel, gatewayModel, genConfig, t0, keyInfo, body) {
  const { key, keyIndex } = keyInfo;
  const generateResult = await generateText(genConfig);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const usage = extractUsage(generateResult.usage, generateResult.providerMetadata);
  const text = generateResult.text || "";
  const toolCalls = generateResult.toolCalls || [];
  const hasToolCalls = toolCalls.length > 0;
  let stopReason = mapAnthropicStopReason(
    generateResult.finishReason,
    hasToolCalls
  );

  const cmApplied = generateResult.providerMetadata?.anthropic?.contextManagement?.appliedEdits || null;
  const cost = recordUsage(key, usage, gatewayModel, generateResult.providerMetadata);
  logRequest({ proto: "msg", model: gatewayModel, tokens: usage.total, ms: Date.now() - t0,
    keyLabel: keyLabel(key), stop: stopReason, tools: hasToolCalls ? toolCalls.length : 0, ...cost,
    cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

  // Build Anthropic content array. Thinking blocks must come FIRST (before text),
  // and each must carry its provider signature so multi-turn requests validate.
  const content = [];
  const reasoning = generateResult.reasoning || [];
  for (const r of reasoning) {
    const sig = r.providerMetadata?.anthropic?.signature;
    if (r.text) {
      content.push({ type: "thinking", thinking: r.text, ...(sig && { signature: sig }) });
    }
  }
  warnEmptyThinking(reasoning, gatewayModel, generateResult.providerMetadata);
  if (text) {
    content.push({ type: "text", text });
  }
  if (hasToolCalls) {
    const toolBlocks = toolCallsToAnthropicBlocks(toolCalls);
    content.push(...toolBlocks);
  } else if (text && body?.tools?.length) {
    // No structured tool call this turn — but the model may have leaked the
    // tool-use markup into the text instead (rare, but it strands the call as
    // angle-bracket text Claude Code can't act on). Salvage it into real
    // tool_use blocks. Gated on hasToolCalls===false so a deliberately-shown
    // example (which always rides alongside a genuine call) is never touched.
    const known = new Set(body.tools.map((t) => t?.name).filter(Boolean));
    const { calls, cleanedText } = salvageLeakedToolCalls(text, known);
    if (calls.length > 0) {
      // Replace the text block we already pushed with the cleaned version, then
      // append the recovered tool_use blocks and flip the stop reason.
      content.pop();
      if (cleanedText) content.push({ type: "text", text: cleanedText });
      for (const c of calls) {
        content.push({ type: "tool_use", id: toAnthropicToolId(null), name: c.name, input: c.input });
      }
      stopReason = "tool_use";
      debugLog(`msg salvaged ${calls.length} leaked tool call(s): ${calls.map((c) => c.name).join(", ")}`);
    }
  }

  // If the model returned nothing (edge case), add an empty text block
  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }

  const response = {
    id: randomMsgId(),
    type: "message",
    role: "assistant",
    // Echo the client's original requested model ID (Anthropic API behaviour),
    // not the reverse-mapped gateway ID which loses the exact dated variant.
    model: claudeModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: anthropicInputTokens(usage),
      cache_creation_input_tokens: usage.cacheWrite || 0,
      ...(cacheCreationBlock(usage) && { cache_creation: cacheCreationBlock(usage) }),
      cache_read_input_tokens: usage.cacheRead || 0,
      output_tokens: usage.completion,
    },
  };

  // Echo server-side context-management results so the client knows which edits
  // the upstream applied (camelCase appliedEdits → snake_case applied_edits).
  if (cmApplied) {
    response.context_management = { applied_edits: cmApplied };
  }

  res.set("x-key-index", String(keyIndex));
  res.set("request-id", `req_${randomId().slice(0, 8)}`);
  res.json(response);
}

// ---------------------------------------------------------------------------
// Anthropic SSE streaming
// ---------------------------------------------------------------------------

function sendSSE(res, event, data) {
  if (event) {
    res.write(`event: ${event}\n`);
  }
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function handleAnthropicStream(_req, res, claudeModel, gatewayModel, genConfig, t0, keyInfo, body) {
  const { key, keyIndex } = keyInfo;
  const messageId = randomMsgId();
  let firstByte = true;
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
      "x-request-id": `req_${randomId().slice(0, 8)}`,
    });
  };

  // Content block tracking
  let blockIndex = 0;
  // Map from AI SDK stream part id → content block index
  const idToBlockIndex = new Map();
  // Set of stream ids we've already started content blocks for
  const startedBlocks = new Set();
  // Accumulated tool input JSON per id (for final content_block_stop)
  const accumulatedInput = new Map();
  // Block indexes we've already emitted content_block_stop for. Used at stream
  // end to close any block the upstream left open (see the safety net below).
  const closedBlocks = new Set();
  // Track whether text has been started (to avoid duplicate text_start)
  let textStarted = false;
  // Whether any reasoning-delta carried visible text. Used to flag the
  // "billed for thinking, returned nothing" case at stream end — see
  // warnEmptyThinking for why that happens and why we forward it as-is.
  let sawReasoningBlock = false;
  let sawReasoningText = false;

  // Leaked-tool-call guard (only when the request offered tools). The model can
  // emit tool-use markup as plain text instead of a structured call; in a stream
  // those text deltas would already be flushed before we could tell. So when
  // tools are present we hold back only the tail that *might* be the start of a
  // tool tag (see firstGuardedTagIndex): safe text flushes immediately, a held
  // tail is either flushed once it proves ordinary or salvaged into real
  // tool_use blocks at stream end. `heldText` is the un-flushed tail; `textIdx`
  // is the index of the open text block we're streaming into.
  const knownToolNames = new Set((body?.tools || []).map((t) => t?.name).filter(Boolean));
  const guardLeaks = knownToolNames.size > 0;
  let heldText = "";
  let textIdx = null;
  let sawRealToolCall = false;

  let stopKeepAlive = () => {};
  try {
    const streamResult = streamText(genConfig);

    // Emit message_start exactly once, on the first content of any kind.
    // Anthropic requires message_start to be the very FIRST event of the stream
    // (a ping before it breaks strict clients like Claude Code). The ping is
    // sent immediately AFTER message_start instead.
    const ensureMessageStart = () => {
      if (!firstByte) return;
      firstByte = false;
      writeHeaders();
      sendSSE(res, "message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: claudeModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        },
      });
      sendSSE(res, "ping", { type: "ping" });
      debugLog(`msg first-byte ${gatewayModel} ${((Date.now() - t0) / 1000).toFixed(2)}s`);
    };

    // Keep the connection alive through a slow first token (see startSseKeepAlive).
    // Anthropic requires message_start to be the first event, so the first beat
    // commits it (which itself emits one ping); later beats emit standalone pings,
    // exactly as the real Anthropic API does during long generations.
    stopKeepAlive = startSseKeepAlive(res, () => {
      const first = firstByte;
      ensureMessageStart();
      if (!first) sendSSE(res, "ping", { type: "ping" });
    });

    for await (const part of streamResult.fullStream) {
      const ptype = part.type;

      // AI SDK surfaces upstream failures as an "error" stream part rather than
      // throwing. If nothing has been sent yet, re-throw so streamWithFailover
      // can switch keys (e.g. 402 credits_exhausted) before any byte goes out.
      if (ptype === "error") {
        if (firstByte && !headersWritten) throw part.error;
        const ue = extractUpstreamError(part.error);
        logRequestError({ proto: "msg", status: ue.status, code: ue.code, message: ue.message, keyLabel: keyLabel(key), action: "流中断" });
        sendSSE(res, "error", {
          type: "error",
          error: { type: "api_error", message: clientErrorMessage(ue.status, ue.code, ue.message) },
        });
        continue;
      }
      // Real content is flowing — stop the keep-alive pings (idempotent).
      stopKeepAlive();

      // --- thinking / reasoning events (must precede text in the block order) ---
      if (ptype === "reasoning-start") {
        ensureMessageStart();
        sawReasoningBlock = true;
        if (!startedBlocks.has(part.id)) {
          startedBlocks.add(part.id);
          const idx = blockIndex++;
          idToBlockIndex.set(part.id, idx);
          sendSSE(res, "content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "thinking", thinking: "" },
          });
        }
        continue;
      } else if (ptype === "reasoning-delta") {
        ensureMessageStart();
        const idx = idToBlockIndex.get(part.id);
        if (idx !== undefined) {
          // A signature may ride on the final delta — emit it as a signature_delta.
          const sig = part.providerMetadata?.anthropic?.signature;
          if (part.text) {
            sawReasoningText = true;
            sendSSE(res, "content_block_delta", {
              type: "content_block_delta",
              index: idx,
              delta: { type: "thinking_delta", thinking: part.text },
            });
          }
          if (sig) {
            sendSSE(res, "content_block_delta", {
              type: "content_block_delta",
              index: idx,
              delta: { type: "signature_delta", signature: sig },
            });
          }
        }
        continue;
      } else if (ptype === "reasoning-end") {
        const idx = idToBlockIndex.get(part.id);
        if (idx !== undefined) {
          sendSSE(res, "content_block_stop", { type: "content_block_stop", index: idx });
          closedBlocks.add(idx);
        }
        continue;
      }

      // --- text events ---
      if (ptype === "text-start") {
        ensureMessageStart();
        if (!textStarted) {
          textStarted = true;
          const idx = blockIndex++;
          idToBlockIndex.set(part.id, idx);
          startedBlocks.add(part.id);
          textIdx = idx;
          sendSSE(res, "content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "text", text: "" },
          });
        }
      } else if (ptype === "text-delta") {
        ensureMessageStart();
        const idx = idToBlockIndex.get(part.id);
        if (idx !== undefined) {
          if (!guardLeaks) {
            sendSSE(res, "content_block_delta", {
              type: "content_block_delta",
              index: idx,
              delta: { type: "text_delta", text: part.text || "" },
            });
          } else {
            // Append to the held tail, then flush everything up to the earliest
            // position that might begin a tool tag. Only that suffix waits.
            heldText += part.text || "";
            const cut = firstGuardedTagIndex(heldText);
            const flush = cut === -1 ? heldText : heldText.slice(0, cut);
            heldText = cut === -1 ? "" : heldText.slice(cut);
            if (flush) {
              sendSSE(res, "content_block_delta", {
                type: "content_block_delta",
                index: idx,
                delta: { type: "text_delta", text: flush },
              });
            }
          }
        }
      } else if (ptype === "text-end") {
        const idx = idToBlockIndex.get(part.id);
        if (idx !== undefined) {
          // Flush any held tail that never became a tool tag. If it IS leaked
          // markup, the post-loop salvage handles it; flushing happens there.
          if (guardLeaks && heldText && firstGuardedTagIndex(heldText) === -1) {
            sendSSE(res, "content_block_delta", {
              type: "content_block_delta",
              index: idx,
              delta: { type: "text_delta", text: heldText },
            });
            heldText = "";
          }
          // When salvage is still possible (heldText holds a candidate tag),
          // defer closing this text block to the post-loop salvage step so it
          // can rewrite/close it correctly. Otherwise close normally here.
          if (!(guardLeaks && heldText)) {
            sendSSE(res, "content_block_stop", {
              type: "content_block_stop",
              index: idx,
            });
            closedBlocks.add(idx);
          }
        }
      }

      // --- tool events ---
      else if (ptype === "tool-input-start") {
        ensureMessageStart();
        sawRealToolCall = true;
        if (!startedBlocks.has(part.id)) {
          startedBlocks.add(part.id);
          accumulatedInput.set(part.id, "");
          const idx = blockIndex++;
          idToBlockIndex.set(part.id, idx);
          sendSSE(res, "content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: {
              type: "tool_use",
              id: toAnthropicToolId(part.id),
              name: part.toolName,
              input: {},
            },
          });
        }
      } else if (ptype === "tool-input-delta") {
        const idx = idToBlockIndex.get(part.id);
        if (idx !== undefined) {
          const acc = (accumulatedInput.get(part.id) || "") + (part.delta || "");
          accumulatedInput.set(part.id, acc);
          sendSSE(res, "content_block_delta", {
            type: "content_block_delta",
            index: idx,
            delta: { type: "input_json_delta", partial_json: part.delta || "" },
          });
        }
      } else if (ptype === "tool-input-end") {
        const idx = idToBlockIndex.get(part.id);
        if (idx !== undefined) {
          sendSSE(res, "content_block_stop", {
            type: "content_block_stop",
            index: idx,
          });
          closedBlocks.add(idx);
        }
      }

      // --- start / finish-step ---
      else if (ptype === "finish-step") {
        // The complete message_delta (stop_reason + full usage incl. cache) is
        // emitted once after the loop. Emitting one here too would duplicate it
        // and can confuse strict SSE clients, so we no-op here.
      }
    }

    stopKeepAlive();
    // Extract final usage / finish reason from the completed stream via the
    // public promise fields (no private _steps/_finishReason access).
    let finalUsage = { prompt: 0, completion: 0, total: 0 };
    let finalFinishReason = "end_turn";
    let hasToolCalls = false;
    let cmApplied = null;
    let providerMeta = null;
    try {
      const toolCalls = await streamResult.toolCalls;
      hasToolCalls = (toolCalls?.length || 0) > 0;
      providerMeta = await streamResult.providerMetadata;
      finalUsage = extractUsage(await streamResult.usage, providerMeta);
      finalFinishReason = mapAnthropicStopReason(
        await streamResult.finishReason,
        hasToolCalls
      );
      cmApplied = providerMeta?.anthropic?.contextManagement?.appliedEdits || null;
    } catch (e) {
      // Nothing emitted yet → upstream errored before any byte. Re-throw so
      // streamWithFailover can switch keys (e.g. 402 credits_exhausted).
      if (firstByte && !headersWritten) throw e;
      // Otherwise the stream already started; fall through with defaults.
    }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);

    // Leaked-tool-call salvage (streaming). If we held back a tail that looks
    // like tool-use markup AND the model produced no real structured call, parse
    // the held text into tool_use blocks and append them. The text block we were
    // streaming into is still open (text-end deferred its stop), so emit the
    // cleaned residual text, close it, then the recovered tool_use blocks.
    let salvagedTool = false;
    if (guardLeaks && heldText && !sawRealToolCall && !hasToolCalls) {
      const { calls, cleanedText } = salvageLeakedToolCalls(heldText, knownToolNames);
      if (calls.length > 0 && textIdx !== null) {
        if (cleanedText) {
          sendSSE(res, "content_block_delta", {
            type: "content_block_delta",
            index: textIdx,
            delta: { type: "text_delta", text: cleanedText },
          });
        }
        if (!closedBlocks.has(textIdx)) {
          sendSSE(res, "content_block_stop", { type: "content_block_stop", index: textIdx });
          closedBlocks.add(textIdx);
        }
        for (const c of calls) {
          const idx = blockIndex++;
          sendSSE(res, "content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "tool_use", id: toAnthropicToolId(null), name: c.name, input: {} },
          });
          sendSSE(res, "content_block_delta", {
            type: "content_block_delta",
            index: idx,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input || {}) },
          });
          sendSSE(res, "content_block_stop", { type: "content_block_stop", index: idx });
          closedBlocks.add(idx);
        }
        heldText = "";
        salvagedTool = true;
        finalFinishReason = "tool_use";
        debugLog(`msg salvaged ${calls.length} leaked tool call(s): ${calls.map((c) => c.name).join(", ")}`);
      }
    }
    // Held tail that turned out NOT to be a tool call: flush it as plain text
    // and close the text block (its stop was deferred during text-end).
    if (guardLeaks && heldText && !salvagedTool && textIdx !== null) {
      sendSSE(res, "content_block_delta", {
        type: "content_block_delta",
        index: textIdx,
        delta: { type: "text_delta", text: heldText },
      });
      if (!closedBlocks.has(textIdx)) {
        sendSSE(res, "content_block_stop", { type: "content_block_stop", index: textIdx });
        closedBlocks.add(textIdx);
      }
      heldText = "";
    }

    const cost = recordUsage(key, finalUsage, gatewayModel, providerMeta);
    logRequest({ proto: "msg", model: gatewayModel, tokens: finalUsage.total, ms: Date.now() - t0,
      keyLabel: keyLabel(key), stop: finalFinishReason, tools: (hasToolCalls || salvagedTool) ? 1 : 0, stream: true, ...cost,
      cacheRead: finalUsage.cacheRead, cacheWrite: finalUsage.cacheWrite });
    if (sawReasoningBlock && !sawReasoningText) {
      // Same signature-only case as the sync path, detected across deltas.
      warnEmptyThinking([{ text: "" }], gatewayModel, providerMeta);
    }

    // If we never sent any content (empty response), send a single empty text block
    if (firstByte) {
      writeHeaders();
      sendSSE(res, "message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: claudeModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        },
      });
      sendSSE(res, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      sendSSE(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "" },
      });
      sendSSE(res, "content_block_stop", { type: "content_block_stop", index: 0 });
    }

    // Safety net: close any block the upstream opened but never ended. The
    // per-block content_block_stop is driven by the upstream's *-end events
    // (reasoning-end / text-end / tool-input-end); if the stream is truncated
    // or finishes while a block is still open, that stop never fires and strict
    // clients (Claude Code) hang waiting for the unclosed block. Emit the
    // missing content_block_stop for every started-but-unclosed index, in order.
    for (const idx of [...idToBlockIndex.values()].sort((a, b) => a - b)) {
      if (!closedBlocks.has(idx)) {
        sendSSE(res, "content_block_stop", { type: "content_block_stop", index: idx });
        closedBlocks.add(idx);
      }
    }

    // Final message_delta if not already sent (finish-step might have already sent it)
    sendSSE(res, "message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: finalFinishReason,
        stop_sequence: null,
        ...(cmApplied && { context_management: { applied_edits: cmApplied } }),
      },
      usage: {
        input_tokens: anthropicInputTokens(finalUsage),
        cache_creation_input_tokens: finalUsage.cacheWrite || 0,
        ...(cacheCreationBlock(finalUsage) && { cache_creation: cacheCreationBlock(finalUsage) }),
        cache_read_input_tokens: finalUsage.cacheRead || 0,
        output_tokens: finalUsage.completion,
      },
    });

    sendSSE(res, "message_stop", { type: "message_stop" });
    res.end();
  } catch (e) {
    stopKeepAlive();
    if (isAbortError(e) || res.destroyed) return; // client left / timeout — nothing to write
    const { status, message, code } = extractUpstreamError(e);
    logRequestError({ proto: "msg", status, code, message, keyLabel: keyLabel(key) });
    // Headers not yet sent → nothing reached the client; re-throw so
    // streamWithFailover retries the next key instead of writing a dead stream.
    if (!headersWritten) throw e;
    if (!res.writableEnded) {
      sendSSE(res, "error", {
        type: "error",
        error: { type: anthropicErrorType(status), message: clientErrorMessage(status, code, message), ...(code && { code }) },
      });
      res.end();
    }
  }
}

// displayName turns a gateway model id into an Anthropic-style display name:
// "anthropic/claude-opus-4.8" → "Claude Opus 4.8", "openai/gpt-5.5" → "GPT 5.5".
const DISPLAY_ACRONYMS = new Set(["gpt", "glm"]);
function displayName(id) {
  const bare = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
  return bare
    .split("-")
    .map((w) => (DISPLAY_ACRONYMS.has(w) ? w.toUpperCase() : /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

export function registerAnthropicRoutes(app) {
  // ==========================================================================
  //  ANTHROPIC /v1/models  (models.list — Anthropic SDK compatible)
  // ==========================================================================
  //
  // Shares its path with the OpenAI-format list in openai.mjs. Anthropic
  // clients are detected by their headers (anthropic-version, or x-api-key
  // without a Bearer Authorization); anything else falls through via next()
  // to the OpenAI handler, so existing OpenAI clients are unaffected.
  // Supports Anthropic cursor pagination: ?limit= / ?after_id= / ?before_id=.

  app.get("/v1/models", authMiddleware, (req, res, next) => {
    const isAnthropic =
      !!req.headers["anthropic-version"] ||
      (!!req.headers["x-api-key"] && !req.headers.authorization);
    if (!isAnthropic) return next();

    const all = getModels().map((m) => ({
      type: "model",
      id: m.id,
      display_name: displayName(m.id),
      created_at: new Date((m.created || 0) * 1000).toISOString(),
    }));

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 1000);
    const afterId = req.query.after_id;
    const beforeId = req.query.before_id;

    let page;
    if (beforeId) {
      const i = all.findIndex((m) => m.id === beforeId);
      const end = i === -1 ? all.length : i;
      page = all.slice(Math.max(0, end - limit), end);
    } else {
      let start = 0;
      if (afterId) {
        const i = all.findIndex((m) => m.id === afterId);
        if (i !== -1) start = i + 1;
      }
      page = all.slice(start, start + limit);
    }

    const lastIdx = page.length ? all.indexOf(page[page.length - 1]) : -1;
    const firstIdx = page.length ? all.indexOf(page[0]) : -1;
    const hasMore = beforeId ? firstIdx > 0 : lastIdx !== -1 && lastIdx < all.length - 1;

    res.json({
      data: page,
      has_more: hasMore,
      first_id: page[0]?.id ?? null,
      last_id: page[page.length - 1]?.id ?? null,
    });
  });

  // ==========================================================================
  //  ANTHROPIC /v1/messages  (Claude Code compatible)
  // ==========================================================================

  app.post("/v1/messages", authMiddleware, async (req, res) => {
    const body = req.body || {};
    const claudeModel = body.model || "claude-sonnet-4-20250514";
    const gatewayModel = resolveModel(claudeModel);
    const messages = body.messages || [];
    const system = body.system;
    const sessionId = getSessionId(req);
    const maxTokens = body.max_tokens || 4096;
    const temperature = body.temperature;
    const topP = body.top_p;
    const topK = body.top_k;
    const stopSequences = body.stop_sequences;
    const stream = !!body.stream;
    const toolChoice = body.tool_choice;

    // Extended thinking. Claude Code sends either:
    //   { type:"enabled", budget_tokens:N }  — fixed thinking budget, or
    //   { type:"adaptive" }                  — model decides depth on its own.
    // resolveThinking maps to providerOptions.anthropic.thinking AND down-converts
    // `enabled`→`adaptive` for models that reject the fixed-budget shape (opus-4.8+),
    // which Claude Code would otherwise trigger a 400 on. When thinking is on,
    // Anthropic forbids temperature/top_p/top_k, so we drop them in that case.
    const thinking = resolveThinking(body.thinking, gatewayModel);

    // Server-side context management (compaction / context-editing). Claude Code
    // sends e.g. { edits:[{type:"clear_thinking_20251015", keep:"all"}] }. The edit
    // bodies pass through verbatim — only the top-level key is camelCased to
    // contextManagement for the AI SDK; the gateway adds the beta header itself.
    const contextManagement =
      body.context_management && typeof body.context_management === "object" && Array.isArray(body.context_management.edits)
        ? body.context_management
        : null;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        type: "error",
        error: { type: "invalid_request_error", message: "messages array is required" },
      });
    }

    if (contextManagement) {
      debugLog(`ctx-mgmt 透传 ${JSON.stringify(contextManagement.edits.map((e) => e.type))}`);
    }

    // Translate messages + tools
    const { system: effectiveSystem, messages: aiMessages } = convertAnthropicMessages(messages, system);
    const aiTools = convertAnthropicTools(body.tools);
    const aiToolChoice = convertToolChoice(toolChoice);

    if (aiMessages.length === 0) {
      return res.status(400).json({
        type: "error",
        error: { type: "invalid_request_error", message: "No valid messages after translation" },
      });
    }

    if (getGatewayCount() === 0) {
      return res.status(503).json({ type: "error", error: { type: "api_error", message: "No upstream API keys available — configure CONTEXT_API_KEY or ACCOUNT_POOL_URL.", code: 503 } });
    }

    // Build genConfig for a given gateway (model factory is per-key).
    const buildConfig = (gw) => {
      // Prompt caching. manual: fold `system` into a cached system message +
      // mark the tail, so the upstream reads the stable prefix and writes only
      // the delta. auto: leave the messages alone and let the gateway place its
      // own breakpoints. off: neither.
      const cacheOn = manualCacheEnabled();
      const outMessages = cacheOn ? withCacheBreakpoints(effectiveSystem, aiMessages) : aiMessages;
      // Thinking is a request-level option, separate from cache breakpoints.
      // Fold thinking + server-side context management into one anthropic block.
      const anthropicOpts = {
        ...(thinking && { thinking }),
        ...(contextManagement && { contextManagement }),
      };
      const providerOptions = {
        ...(Object.keys(anthropicOpts).length && { anthropic: anthropicOpts }),
        ...gatewayCacheOptions(), // { gateway: { caching:'auto', … } } in auto mode
      };
      // Turn-boundary guard: append role markers so the model halts before
      // emitting a fabricated user turn (long-context role bleed). User's own
      // stop_sequences take precedence and are preserved.
      const userStops = stopSequences ? (Array.isArray(stopSequences) ? stopSequences : [stopSequences]) : [];
      const mergedStops = mergeStopSequences(userStops, ENABLE_TURN_GUARD);
      return {
        model: gw(gatewayModel),
        messages: outMessages,
        // We intentionally fold `system` into a cached system message for prompt
        // caching; suppress the SDK's prompt-injection warning for that.
        ...(cacheOn && { allowSystemInMessages: true }),
        ...(!cacheOn && effectiveSystem && { system: effectiveSystem }),
        ...(Object.keys(aiTools).length > 0 && { tools: aiTools }),
        ...(aiToolChoice && { toolChoice: aiToolChoice }),
        maxOutputTokens: maxTokens,
        // Anthropic disallows sampling params when extended thinking is enabled.
        ...(!thinking && temperature !== undefined && { temperature }),
        ...(!thinking && topP !== undefined && { topP }),
        ...(!thinking && topK !== undefined && { topK }),
        ...(mergedStops.length > 0 && { stopSequences: mergedStops }),
        ...(Object.keys(providerOptions).length > 0 && { providerOptions }),
        abortSignal: signal,
        // The SDK's default onError is console.error(error), which dumps the
        // whole nested error object (~40 lines) for a single 402. Our own
        // handlers report the failure with context; keep the raw object at
        // debug level only.
        onError: silenceSdkError("msg"),
      };
    };

    const t0 = Date.now();

    // Abort the upstream call if the client disconnects mid-flight or the
    // upstream hangs past UPSTREAM_TIMEOUT_MS — stops billing output tokens for
    // a response nobody's reading, and frees a stuck request's key binding.
    const { signal, cleanup } = abortSignalForRequest(res);

    // Credit-aware routing hints: haiku-tier requests drain poor keys instead
    // of burning the session's rich key; the input-size estimate arms the
    // proactive rebind (jump off a nearly-dry key while the context is small).
    const routeOpts = {
      drain: isDrainModel(gatewayModel),
      inputTokens: roughInputTokens(body),
    };

    try {
      if (stream) {
        // Stream: failover only matters before the first byte. handleAnthropicStream
        // picks a key, and if it errors before sending headers we retry with another.
        await streamWithFailover(res, (entry) =>
          handleAnthropicStream(req, res, claudeModel, gatewayModel, buildConfig(entry.gw), t0, entry, body)
        , sessionId, routeOpts);
      } else {
        await runWithFailover((entry) =>
          handleAnthropicSync(req, res, claudeModel, gatewayModel, buildConfig(entry.gw), t0, entry, body)
        , sessionId, routeOpts);
      }
    } catch (e) {
      if (isAbortError(e) || signal.aborted) {
        debugLog(`msg 客户端断开/超时，已中止上游 (${claudeModel})`);
        return;
      }
      const { status, message, code } = extractUpstreamError(e);
      logRequestError({ proto: "msg", status, code, message });
      if (!res.headersSent) {
        res.status(status).json({
          type: "error",
          error: { type: anthropicErrorType(status), message: clientErrorMessage(status, code, message), ...(code && { code }) },
        });
      }
    } finally {
      cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // POST /v1/messages/count_tokens
  // ---------------------------------------------------------------------------

  app.post("/v1/messages/count_tokens", authMiddleware, async (req, res) => {
    const body = req.body || {};
    const messages = body.messages || [];
    const system = body.system;

    // Local estimate via gpt-tokenizer (see estimateInputTokens). No upstream
    // request → free + instant. estimateInputTokens self-falls-back to a char
    // heuristic if the tokenizer can't load, so this path won't throw; the
    // try/catch is a final backstop that still returns a usable number.
    try {
      const input_tokens = await estimateInputTokens({ system, messages, tools: body.tools });
      res.json({ input_tokens });
    } catch (e) {
      logRequestError({ proto: "msg", status: 500, message: e.message, action: "count_tokens" });
      res.json({ input_tokens: 0 });
    }
  });
}

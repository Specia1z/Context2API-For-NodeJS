// v7: image generation graduated out of experimental — `experimental_generateImage`
// is now `generateImage`.
import { generateText, streamText, tool, jsonSchema, generateImage } from "ai";
import {
  runWithFailover,
  streamWithFailover,
  recordUsage,
  totalRequests,
  usageStore,
  getGatewayCount,
  isDrainModel,
  keyLabel,
  getRawCatalog,
  keyCreditsByMask,
  routingStrategy,
} from "./gateway.mjs";
import {
  authMiddleware,
  err,
  extractUpstreamError,
  clientErrorMessage,
  extractUsage,
  mapFinishReason,
  openaiErrorType,
  randomId,
  randomChatId,
  getSessionId,
  roughInputTokens,
  abortSignalForRequest,
  isAbortError,
  startSseKeepAlive,
  imageFilePart,
} from "./util.mjs";
import { logRequest, logRequestError, silenceSdkError, debugLog } from "./core/reqlog.mjs";
import { getModels, resolveModel, CONTEXT_GATEWAY_URL, manualCacheEnabled, gatewayCacheOptions, withCacheBreakpoints, resolveThinking } from "./config.mjs";
import { sentinelStatus } from "./sentinel.mjs";
// Built from frontend/ by `npm run build:ui` (see scripts/build-ui.mjs).
import { ADMIN_HTML } from "./ui/bundle.mjs";

// ==========================================================================
//  OPENAI /v1/chat/completions  (existing, kept for backward compatibility)
// ==========================================================================

/**
 * Convert an OpenAI `tools` array into an AI SDK v7 ToolSet.
 * OpenAI wire format: [{ type:"function", function:{ name, description, parameters } }]
 * (older clients sometimes send the function object directly).
 */
export function convertOpenAITools(openaiTools) {
  if (!Array.isArray(openaiTools) || openaiTools.length === 0) return {};
  const toolSet = {};
  for (const t of openaiTools) {
    const fn = t?.function || t;
    if (!fn || !fn.name) continue;
    const params = (fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters))
      ? { ...fn.parameters }
      : {};
    if (!params.type) params.type = "object";
    if (params.type === "object" && !params.properties) params.properties = {};
    toolSet[fn.name] = tool({
      description: fn.description || `Call the ${fn.name} function`,
      inputSchema: jsonSchema(params),
    });
  }
  return toolSet;
}

/** Convert OpenAI tool_choice to AI SDK toolChoice. */
function convertOpenAIToolChoice(toolChoice) {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === "string") {
    const map = { auto: "auto", none: "none", required: "required" };
    return map[toolChoice] || "auto";
  }
  if (toolChoice.type === "function" && toolChoice.function?.name) {
    return { type: "tool", toolName: toolChoice.function.name };
  }
  return "auto";
}

/**
 * Convert OpenAI chat messages into AI SDK v7 ModelMessage[] + system string.
 *
 * Unlike the previous prompt-based path, this preserves tool calls and tool
 * results so multi-turn tool conversations work natively:
 *   - assistant.tool_calls       → assistant message with tool-call parts
 *   - role:"tool" (tool_call_id) → tool message with a tool-result part
 * Consecutive tool messages are merged into one (Anthropic requires a single
 * tool-result turn immediately after the assistant tool-call turn).
 */
function convertOpenAIMessages(messages) {
  // toolCallId → toolName (tool-result parts need the tool name in v5)
  const toolNameById = new Map();
  for (const m of messages) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id && tc.function?.name) toolNameById.set(tc.id, tc.function.name);
      }
    }
  }

  const flatten = (content) => {
    if (content === null || content === undefined) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.filter((p) => p.type === "text" && p.text).map((p) => p.text).join("\n");
    }
    return String(content);
  };

  // Extract AI SDK file parts from an OpenAI content array.
  // OpenAI image format: { type:"image_url", image_url:{ url:"https://..."|"data:..." } }.
  // Emitted as v7 file parts (the `image` part type is deprecated — see util.mjs).
  const imageParts = (content) => {
    if (!Array.isArray(content)) return [];
    const parts = [];
    for (const p of content) {
      if (p.type === "image_url") {
        const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
        if (url) parts.push(imageFilePart(url));
      }
    }
    return parts;
  };

  let system;
  const out = [];

  for (const m of messages) {
    const role = m?.role;
    if (!role) continue;

    if (role === "system") {
      const txt = flatten(m.content);
      if (txt) system = system ? `${system}\n\n${txt}` : txt;
      continue;
    }

    if (role === "tool") {
      const toolCallId = m.tool_call_id || m.toolCallId;
      if (!toolCallId) continue;
      out.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId,
          toolName: toolNameById.get(toolCallId) || "unknown",
          output: { type: "text", value: flatten(m.content) },
        }],
      });
      continue;
    }

    if (role === "assistant") {
      const parts = [];
      const txt = flatten(m.content);
      if (txt) parts.push({ type: "text", text: txt });
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc.function?.name) continue;
          let input = {};
          try {
            input = typeof tc.function.arguments === "string"
              ? JSON.parse(tc.function.arguments || "{}")
              : (tc.function.arguments || {});
          } catch { input = {}; }
          parts.push({
            type: "tool-call",
            toolCallId: tc.id || `call_${randomId().slice(0, 8)}`,
            toolName: tc.function.name,
            input,
          });
        }
      }
      if (parts.length === 0) continue;
      if (parts.length === 1 && parts[0].type === "text") {
        out.push({ role: "assistant", content: parts[0].text });
      } else {
        out.push({ role: "assistant", content: parts });
      }
      continue;
    }

    // user (and any unknown role → treated as user)
    const imgs = imageParts(m.content);
    const content = flatten(m.content);
    if (!content && imgs.length === 0) continue;
    if (imgs.length > 0) {
      const parts = [];
      if (content) parts.push({ type: "text", text: content });
      parts.push(...imgs);
      out.push({ role: "user", content: parts });
    } else {
      out.push({ role: "user", content });
    }
  }

  // Merge consecutive tool messages into a single tool turn.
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

async function handleOpenAISync(_req, res, model, genConfig, t0, keyInfo) {
  const { key, keyIndex } = keyInfo;
  const result = await generateText(genConfig);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const usage = extractUsage(result.usage, result.providerMetadata);
  const finishReason = mapFinishReason(result.finishReason);
  const genId = result.providerMetadata?.gateway?.generationId;

  const cost = recordUsage(key, usage, model, result.providerMetadata);
  logRequest({ proto: "chat", model, tokens: usage.total, ms: Date.now() - t0, keyLabel: keyLabel(key), stop: finishReason, ...cost,
    cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

  const text = result.text || "";
  const allToolCalls = (result.toolCalls || []).map((tc) => ({
    id: tc.toolCallId || `call_${randomId().slice(0, 8)}`,
    type: "function",
    function: {
      name: tc.toolName,
      arguments: typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input || {}),
    },
  }));

  // OpenAI semantics: content is the text; null when only tool calls; "" when neither.
  const message = { role: "assistant", content: text || (allToolCalls.length ? null : "") };
  // Reasoning models expose their thinking separately — surface it as
  // reasoning_content (DeepSeek/Zhipu/OpenRouter convention).
  const reasoning = result.reasoningText || (Array.isArray(result.reasoning) ? result.reasoning.map((r) => r.text || "").join("") : "");
  if (reasoning) message.reasoning_content = reasoning;
  if (allToolCalls.length) {
    message.tool_calls = allToolCalls;
  }

  const response = {
    id: randomChatId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: allToolCalls.length ? "tool_calls" : finishReason }],
    usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.total, prompt_tokens_details: { cached_tokens: usage.cacheRead || 0 } },
  };
  if (genId) response.system_fingerprint = genId;

  res.set("x-key-index", String(keyIndex));
  res.json(response);
}

async function handleOpenAIStream(_req, res, model, genConfig, t0, keyInfo) {
  const { key, keyIndex } = keyInfo;
  // Defer writeHead so a pre-first-byte upstream failure can still fail over.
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

  const chatId = randomChatId();
  const created = Math.floor(Date.now() / 1000);
  let firstChunk = true;

  // OpenAI streaming tool_calls: the first delta for a call carries
  // {index,id,type,function:{name,arguments:""}}; later deltas carry
  // {index,function:{arguments:"<partial>"}}. Map AI SDK tool ids → index.
  const toolIndexById = new Map();
  let nextToolIndex = 0;

  const sendChunk = (delta, finish_reason = null, extra = {}) => {
    writeHeaders();
    res.write(
      `data: ${JSON.stringify({
        id: chatId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason }],
        ...extra,
      })}\n\n`
    );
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
        sendChunk({}, "error");
        continue;
      }
      if (firstChunk && (ptype === "text-delta" || ptype === "reasoning-delta" || ptype === "tool-input-start")) {
        firstChunk = false;
        stopKeepAlive();
        debugLog(`chat first-byte ${model} ${((Date.now() - t0) / 1000).toFixed(2)}s`);
      }

      if (ptype === "text-delta") {
        sendChunk({ content: part.text || "" });
      } else if (ptype === "reasoning-delta") {
        // Reasoning models (e.g. glm-5.2) stream their thinking separately.
        // Forward it as delta.reasoning_content — the de-facto field used by
        // DeepSeek/Zhipu/OpenRouter, so clients can render the thought stream.
        if (part.text) sendChunk({ reasoning_content: part.text });
      } else if (ptype === "tool-input-start") {
        const idx = nextToolIndex++;
        toolIndexById.set(part.id, idx);
        sendChunk({
          tool_calls: [{
            index: idx,
            id: part.id,
            type: "function",
            function: { name: part.toolName, arguments: "" },
          }],
        });
      } else if (ptype === "tool-input-delta") {
        const idx = toolIndexById.get(part.id);
        if (idx !== undefined) {
          sendChunk({ tool_calls: [{ index: idx, function: { arguments: part.delta || "" } }] });
        }
      }
    }

    const hasToolCalls = toolIndexById.size > 0;
    const finishReason = mapFinishReason(await streamResult.finishReason);
    const providerMeta = await streamResult.providerMetadata;
    const usage = extractUsage(await streamResult.usage, providerMeta);

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    const cost = recordUsage(key, usage, model, providerMeta);
    logRequest({ proto: "chat", model, tokens: usage.total, ms: Date.now() - t0, keyLabel: keyLabel(key),
      stop: finishReason, tools: hasToolCalls ? toolIndexById.size : 0, stream: true, ...cost,
      cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

    stopKeepAlive();
    sendChunk(
      {},
      hasToolCalls ? "tool_calls" : finishReason,
      usage.total > 0
        ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.total, prompt_tokens_details: { cached_tokens: usage.cacheRead || 0 } } }
        : {}
    );

    res.write("data: [DONE]\n\n");
    res.end();
  } catch (e) {
    stopKeepAlive();
    if (isAbortError(e) || res.destroyed) { if (!headersWritten) throw e; return; }
    const { status, message, code } = extractUpstreamError(e);
    logRequestError({ proto: "chat", status, code, message, keyLabel: keyLabel(key) });
    if (!headersWritten) throw e;
    if (!res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          error: { message: clientErrorMessage(status, code, message), type: openaiErrorType(status), code: code || status },
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          id: chatId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "error" }],
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    }
  }
}

export function registerOpenAIRoutes(app) {
  // ---------------------------------------------------------------------------
  // OpenAI routes
  // ---------------------------------------------------------------------------

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      gateway: CONTEXT_GATEWAY_URL,
      models: getModels().length,
      keys: getGatewayCount(),
      strategy: routingStrategy(),
      total_requests: totalRequests(),
      sentinel: sentinelStatus(),
    });
  });

  app.get("/v1/models", authMiddleware, (_req, res) => {
    res.json({ object: "list", data: getModels() });
  });

  /**
   * Full upstream catalog — pricing, tags, descriptions, hosting provider.
   *
   * Separate from /v1/models on purpose: that endpoint must keep the
   * OpenAI-compatible shape clients parse, and widening it risks breaking a
   * client that validates the response. This one exists for the console's
   * catalog view and is free to carry whatever upstream reports.
   *
   * Served from the cache populated by the existing model refresh, so opening
   * the page costs no upstream request.
   */
  app.get("/v1/models/catalog", authMiddleware, (_req, res) => {
    const models = getRawCatalog();
    res.json({
      object: "list",
      count: models.length,
      // Rows are passed through verbatim. The pricing shape varies by model
      // type (token / per-image / per-second / tiered), and normalising it
      // here would mean deciding on the server what the UI can render — a
      // decision better made where the rendering happens.
      data: models,
    });
  });

  app.get("/v1/usage", authMiddleware, (_req, res) => {
    const perKey = {};
    const credits = keyCreditsByMask();
    let total = {
      requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, creditsSpent: 0,
    };
    for (const [k, v] of Object.entries(usageStore.keys)) {
      perKey[k] = { ...v, ...(credits[k] !== undefined && { creditsLeft: credits[k] }) };
      total.requests += v.requests;
      total.promptTokens += v.promptTokens;
      total.completionTokens += v.completionTokens;
      total.totalTokens += v.totalTokens;
      total.cacheReadTokens += v.cacheReadTokens || 0;
      total.cacheWriteTokens += v.cacheWriteTokens || 0;
      total.creditsSpent += v.creditsSpent || 0;
    }
    // Keys with credit data but no traffic yet still show their balance.
    for (const [k, c] of Object.entries(credits)) {
      if (!perKey[k]) perKey[k] = { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, creditsLeft: c };
    }
    // Per-model breakdown with cache-hit rates, plus a Claude vs non-Claude
    // summary — cacheControl is Anthropic-only, so the blended total hit rate
    // is diluted by models that can never hit the ephemeral cache.
    const hitRate = (read, prompt) => {
      const denom = (read || 0) + (prompt || 0);
      return denom > 0 ? Math.round(((read || 0) / denom) * 1000) / 10 : null;
    };
    const perModel = {};
    const claude = { requests: 0, promptTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const nonClaude = { requests: 0, promptTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const [m, v] of Object.entries(usageStore.models)) {
      perModel[m] = { ...v, cacheHitRatePct: hitRate(v.cacheReadTokens, v.promptTokens) };
      const bucket = m.startsWith("anthropic/") ? claude : nonClaude;
      bucket.requests += v.requests || 0;
      bucket.promptTokens += v.promptTokens || 0;
      bucket.cacheReadTokens += v.cacheReadTokens || 0;
      bucket.cacheWriteTokens += v.cacheWriteTokens || 0;
    }
    res.json({
      uptime_seconds: Math.floor((Date.now() - usageStore.startTime) / 1000),
      keys: getGatewayCount(),
      strategy: routingStrategy(),
      cache_summary: {
        claude: { ...claude, cacheHitRatePct: hitRate(claude.cacheReadTokens, claude.promptTokens) },
        non_claude: { ...nonClaude, cacheHitRatePct: hitRate(nonClaude.cacheReadTokens, nonClaude.promptTokens) },
      },
      per_model: perModel,
      per_key: perKey,
      total,
    });
  });

  app.post("/v1/usage/reset", authMiddleware, (_req, res) => {
    usageStore.keys = {};
    usageStore.models = {};
    usageStore.startTime = Date.now();
    res.json({ status: "reset", message: "Usage counters cleared." });
  });

  // The console itself is served WITHOUT authMiddleware: a browser navigating
  // here cannot send an Authorization header, so gating the HTML would make the
  // UI unreachable whenever RELAY_API_KEY is set. The page is an inert shell —
  // every byte of data it shows comes from /api/* and /v1/*, which ARE gated,
  // and it prompts for a password on load.
  const sendConsole = (_req, res) => res.type("html").send(ADMIN_HTML);
  app.get("/admin", sendConsole);
  app.get("/", sendConsole);

  app.post("/v1/chat/completions", authMiddleware, async (req, res) => {
    const body = req.body || {};
    // Resolve model aliases the same way the Anthropic/Responses endpoints do:
    // bare names ("gpt-5.5" → "openai/gpt-5.5"), Claude Code ids, dated ids, …
    const model = resolveModel(body.model || "deepseek/deepseek-v4-pro");
    const messages = body.messages || [];
    const stream = !!body.stream;
    const sessionId = getSessionId(req);
    const maxTokens = body.max_tokens || body.maxOutputTokens || undefined;
    const temperature = body.temperature;
    const topP = body.top_p;
    const stop = body.stop;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json(err(400, "messages array is required"));
    }

    const { system: effectiveSystem, messages: chatMessages } = convertOpenAIMessages(messages);

    if (chatMessages.length === 0) {
      return res.status(400).json(err(400, "No valid messages after normalization"));
    }

    if (getGatewayCount() === 0) {
      return res.status(503).json({ type: "error", error: { type: "api_error", message: "No upstream API keys available — configure CONTEXT_API_KEY or ACCOUNT_POOL_URL.", code: 503 } });
    }

    const aiTools = convertOpenAITools(body.tools);
    const aiToolChoice = convertOpenAIToolChoice(body.tool_choice);
    const hasTools = Object.keys(aiTools).length > 0;

    if (hasTools) {
      debugLog(`chat ${model} tools=${Object.keys(aiTools).length} (native tool calling)`);
    }

    const { signal, cleanup } = abortSignalForRequest(res);

    // Reasoning / extended thinking.
    //
    // The gateway documents a top-level `reasoning` option and an OpenAI-style
    // `reasoning: {effort}` request field, but probing this upstream showed
    // neither produces reasoning output on Anthropic models — only the native
    // providerOptions.anthropic.thinking shape does (same model, same prompt:
    // openai.reasoningEffort → 0 chars, anthropic.thinking → 190 chars).
    //
    // So the client's request is normalised into whichever shape the target
    // model's provider actually understands: Anthropic models get `thinking`
    // (via resolveThinking, which also handles the adaptive/enabled split that
    // differs per model), OpenAI-family models get reasoningEffort.
    const reasoningOpts = (() => {
      const r = body.reasoning;
      if (!r || typeof r !== "object") return undefined;
      if (r.enabled === false || r.effort === "none") return undefined;

      if (/^anthropic\//.test(model) || /claude/i.test(model)) {
        // max_tokens maps to a budget; effort maps to adaptive/enabled.
        const thinking = resolveThinking(
          r.max_tokens
            ? { type: "enabled", budget_tokens: r.max_tokens }
            : { type: "enabled", budget_tokens: 2048 },
          model,
        );
        return thinking ? { anthropic: { thinking } } : undefined;
      }
      if (r.effort) {
        // reasoningSummary is required alongside effort for some OpenAI models
        // to emit anything at all; "auto" is the safe default.
        return { openai: { reasoningEffort: r.effort, reasoningSummary: r.summary || "auto" } };
      }
      return undefined;
    })();

    const buildConfig = (gw) => {
      // Prompt caching. manual: fold `system` into a cached system message +
      // mark the tail (cacheControl is Anthropic-specific; other providers
      // ignore it). auto: the gateway inserts breakpoints itself. off: neither.
      const cacheOn = manualCacheEnabled();
      const outMessages = cacheOn ? withCacheBreakpoints(effectiveSystem, chatMessages) : chatMessages;
      const providerOptions = { ...gatewayCacheOptions(), ...reasoningOpts };
      return {
        model: gw(model),
        messages: outMessages,
        ...(cacheOn && { allowSystemInMessages: true }),
        ...(!cacheOn && effectiveSystem && { system: effectiveSystem }),
        ...(hasTools && { tools: aiTools }),
        ...(aiToolChoice && { toolChoice: aiToolChoice }),
        ...(maxTokens && { maxOutputTokens: maxTokens }),
        ...(temperature !== undefined && { temperature }),
        ...(topP !== undefined && { topP }),
        ...(stop && { stopSequences: Array.isArray(stop) ? stop : [stop] }),
        ...(Object.keys(providerOptions).length > 0 && { providerOptions }),
        abortSignal: signal,
        // The SDK's default onError is console.error(error), which dumps the
        // whole nested error object (~40 lines) for a single 402. Our own
        // handlers report the failure with context; keep the raw object at
        // debug level only.
        onError: silenceSdkError("chat"),
      };
    };

    const t0 = Date.now();
    const routeOpts = { drain: isDrainModel(model), inputTokens: roughInputTokens(body) };

    try {
      if (stream) {
        await streamWithFailover(res, (entry) =>
          handleOpenAIStream(req, res, model, buildConfig(entry.gw), t0, entry)
        , sessionId, routeOpts);
      } else {
        await runWithFailover((entry) =>
          handleOpenAISync(req, res, model, buildConfig(entry.gw), t0, entry)
        , sessionId, routeOpts);
      }
    } catch (e) {
      if (isAbortError(e) || signal.aborted) {
        debugLog(`chat 客户端断开/超时，已中止上游 (${model})`);
        return;
      }
      const { status, message, code } = extractUpstreamError(e);
      logRequestError({ proto: "chat", status, code, message });
      if (!res.headersSent) {
        res.status(status).json({
          error: { message: clientErrorMessage(status, code, message), type: openaiErrorType(status), code: code || status },
        });
      }
    } finally {
      cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // OpenAI Images API  /v1/images/generations
  // Backed by the gateway's image models (gpt-image-2, flux, seedream, …) via
  // AI SDK generateImage. Always returns b64_json — the upstream yields raw
  // image bytes, not a hosted URL. size caps at a 3840px longest edge upstream.
  // ---------------------------------------------------------------------------
  app.post("/v1/images/generations", authMiddleware, async (req, res) => {
    const body = req.body || {};
    const model = resolveModel(body.model || "openai/gpt-image-2");
    const prompt = body.prompt;
    const n = Math.max(1, Math.min(10, body.n || 1));
    // OpenAI sends size as "1024x1024" | "auto"; pass through unless "auto".
    const size = body.size && body.size !== "auto" ? body.size : undefined;
    const sessionId = getSessionId(req);

    if (!prompt || typeof prompt !== "string") {
      return res.status(400).json(err(400, "prompt is required"));
    }
    if (getGatewayCount() === 0) {
      return res.status(503).json({ type: "error", error: { type: "api_error", message: "No upstream API keys available — configure CONTEXT_API_KEY or ACCOUNT_POOL_URL.", code: 503 } });
    }

    const t0 = Date.now();
    try {
      await runWithFailover(async (entry) => {
        const result = await generateImage({
          model: entry.gw.imageModel(model),
          prompt,
          n,
          ...(size && { size }),
          ...(body.aspect_ratio && { aspectRatio: body.aspect_ratio }),
          ...(body.seed !== undefined && { seed: body.seed }),
        });
        const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
        const images = result.images?.length ? result.images : (result.image ? [result.image] : []);
        const cost = recordUsage(entry.key, { prompt: 0, completion: 0, total: 0 }, model, result.providerMetadata);
        logRequest({ proto: "img", model, tokens: 0, ms: Date.now() - t0, keyLabel: keyLabel(entry.key), stop: `n=${images.length}`, ...cost });
        res.set("x-key-index", String(entry.keyIndex));
        res.json({
          created: Math.floor(Date.now() / 1000),
          data: images.map((img) => ({ b64_json: img.base64 })),
        });
      }, sessionId, { drain: true }); // one-shot, no prompt cache → eat tail credits
    } catch (e) {
      const { status, message, code } = extractUpstreamError(e);
      logRequestError({ proto: "img", status, code, message });
      if (!res.headersSent) {
        res.status(status).json({
          error: { message: clientErrorMessage(status, code, message), type: openaiErrorType(status), code: code || status },
        });
      }
    }
  });
}

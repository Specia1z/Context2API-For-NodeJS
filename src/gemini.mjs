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
  extractUpstreamError,
  clientErrorMessage,
  extractUsage,
  mapFinishReason,
  getSessionId,
  roughInputTokens,
  abortSignalForRequest,
  isAbortError,
  startSseKeepAlive,
  filePart,
} from "./util.mjs";
import { logRequest, logRequestError, silenceSdkError, debugLog } from "./core/reqlog.mjs";
import { getModels, RELAY_API_KEY, gatewayCacheOptions } from "./config.mjs";

// ==========================================================================
//  GOOGLE GEMINI native API  (/v1beta/models/{model}:generateContent …)
//
//  Speaks the Google Generative Language protocol so native Gemini clients
//  (@google/genai SDK, gemini-cli, etc.) work unchanged. Requests are
//  translated to the AI SDK and served through the same gateway/failover as
//  the other endpoints; only google/* models make sense here.
// ==========================================================================

// --- auth: Gemini clients send x-goog-api-key or ?key=; also accept Bearer ---
function geminiAuth(req, res, next) {
  if (!RELAY_API_KEY) return next();
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const key =
    req.headers["x-goog-api-key"] ||
    req.query.key ||
    bearer ||
    req.headers["x-api-key"];
  if (key === RELAY_API_KEY) return next();
  return res
    .status(403)
    .json({ error: { code: 403, message: "Invalid API key", status: "PERMISSION_DENIED" } });
}

// Map an HTTP status to a Google RPC status string.
function geminiStatus(status) {
  switch (status) {
    case 400: return "INVALID_ARGUMENT";
    case 401:
    case 403: return "PERMISSION_DENIED";
    case 404: return "NOT_FOUND";
    case 413: return "REQUEST_TOO_LARGE";
    case 429: return "RESOURCE_EXHAUSTED";
    case 503: return "UNAVAILABLE";
    default: return status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT";
  }
}

// Map an AI SDK finish reason to a Gemini finishReason enum. Gemini keeps
// finishReason=STOP even when the turn emitted functionCall parts.
function geminiFinishReason(finishReason) {
  const r = mapFinishReason(finishReason);
  if (r === "length") return "MAX_TOKENS";
  if (r === "content_filter" || r === "content-filter") return "SAFETY";
  return "STOP";
}

// Resolve a native Gemini model name to a gateway model id.
//   "models/gemini-2.5-pro" / "gemini-2.5-pro" → "google/gemini-2.5-pro"
// An already provider-qualified id (contains "/") is passed through.
function resolveGeminiModel(raw) {
  let m = (raw || "").trim();
  if (m.startsWith("models/")) m = m.slice("models/".length);
  if (!m) return "google/gemini-2.5-pro";
  if (m.includes("/")) return m;
  return "google/" + m;
}

// --- request translation: Gemini GenerateContentRequest → AI SDK ------------

function convertGeminiTools(body) {
  const decls = [];
  for (const t of body.tools || []) {
    const fds = t.functionDeclarations || t.function_declarations || [];
    for (const fd of fds) if (fd) decls.push(fd);
  }
  if (decls.length === 0) return {};
  const set = {};
  for (const fd of decls) {
    if (!fd.name) continue;
    const params =
      fd.parameters && typeof fd.parameters === "object" && !Array.isArray(fd.parameters)
        ? { ...fd.parameters }
        : {};
    if (!params.type) params.type = "object";
    if (params.type === "object" && !params.properties) params.properties = {};
    set[fd.name] = tool({
      description: fd.description || `Call the ${fd.name} function`,
      inputSchema: jsonSchema(params),
    });
  }
  return set;
}

function convertGeminiToolChoice(body) {
  const mode = (body.toolConfig || body.tool_config)?.functionCallingConfig?.mode
    || (body.toolConfig || body.tool_config)?.function_calling_config?.mode;
  if (!mode) return undefined;
  const m = String(mode).toUpperCase();
  if (m === "ANY") return "required";
  if (m === "NONE") return "none";
  return "auto"; // AUTO
}

/**
 * Convert Gemini `contents[]` + systemInstruction into AI SDK ModelMessage[].
 *   role "model" → assistant · "user" → user · functionResponse parts → tool msg
 *   parts: text · inlineData(image) · functionCall(assistant) · functionResponse(tool)
 */
function convertGeminiRequest(body) {
  let system;
  const si = body.systemInstruction || body.system_instruction;
  if (si) {
    const txt = (si.parts || []).filter((p) => p?.text).map((p) => p.text).join("\n");
    if (txt) system = txt;
  }

  const out = [];
  for (const c of body.contents || []) {
    const parts = Array.isArray(c?.parts) ? c.parts : [];
    const fnResponses = parts.filter((p) => p.functionResponse || p.function_response);
    const fnCalls = parts.filter((p) => p.functionCall || p.function_call);
    const textParts = parts.filter((p) => typeof p.text === "string" && p.text);
    // inlineData carries ANY base64 blob (image / PDF / audio), distinguished by
    // mimeType; fileData references an uploaded file by URI (Files API / GCS).
    const inlineParts = parts.filter((p) => p.inlineData || p.inline_data);
    const fileParts = parts.filter((p) => p.fileData || p.file_data);

    // Tool results (functionResponse) → a tool message.
    if (fnResponses.length > 0) {
      out.push({
        role: "tool",
        content: fnResponses.map((p) => {
          const fr = p.functionResponse || p.function_response;
          return {
            type: "tool-result",
            toolCallId: fr.name || "unknown",
            toolName: fr.name || "unknown",
            output: { type: "json", value: fr.response ?? {} },
          };
        }),
      });
      continue;
    }

    const role = c?.role === "model" ? "assistant" : "user";

    if (role === "assistant") {
      const ap = [];
      const t = textParts.map((p) => p.text).join("");
      if (t) ap.push({ type: "text", text: t });
      for (const p of fnCalls) {
        const fc = p.functionCall || p.function_call;
        if (!fc?.name) continue;
        ap.push({ type: "tool-call", toolCallId: fc.name, toolName: fc.name, input: fc.args || {} });
      }
      if (ap.length === 0) continue;
      out.push({ role: "assistant", content: ap.length === 1 && ap[0].type === "text" ? ap[0].text : ap });
      continue;
    }

    // user
    const up = [];
    const t = textParts.map((p) => p.text).join("");
    if (t) up.push({ type: "text", text: t });
    for (const p of inlineParts) {
      const d = p.inlineData || p.inline_data;
      if (!d?.data) continue;
      const mime = d.mimeType || d.mime_type || "image/png";
      // Images and documents are both v7 file parts, distinguished only by
      // mediaType — the provider routes on that. (Pre-v7 this needed an
      // explicit image/file branch; the `image` part type is now deprecated.)
      up.push(filePart(`data:${mime};base64,${d.data}`, mime, "image/png"));
    }
    for (const p of fileParts) {
      const d = p.fileData || p.file_data;
      const uri = d?.fileUri || d?.file_uri;
      if (!uri) continue;
      up.push(filePart(uri, d.mimeType || d.mime_type, "application/octet-stream"));
    }
    if (up.length === 0) continue;
    out.push({ role: "user", content: up.length === 1 && up[0].type === "text" ? up[0].text : up });
  }

  return { system, messages: out };
}

function buildUsageMetadata(usage) {
  const md = {
    promptTokenCount: usage.prompt || 0,
    candidatesTokenCount: usage.completion || 0,
    totalTokenCount: usage.total || 0,
  };
  if (usage.cacheRead) md.cachedContentTokenCount = usage.cacheRead;
  return md;
}

// --- non-streaming: build a Gemini GenerateContentResponse ------------------
async function handleGeminiSync(res, model, gatewayModel, genConfig, t0, keyInfo) {
  const { key, keyIndex } = keyInfo;
  const result = await generateText(genConfig);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const usage = extractUsage(result.usage, result.providerMetadata);
  const cost = recordUsage(key, usage, gatewayModel, result.providerMetadata);

  const parts = [];
  if (result.text) parts.push({ text: result.text });
  for (const tc of result.toolCalls || []) {
    parts.push({
      functionCall: {
        name: tc.toolName,
        args: typeof tc.input === "string" ? safeJson(tc.input) : (tc.input || {}),
      },
    });
  }
  // Image-generation models return their output as files → inlineData parts.
  for (const f of result.files || []) {
    const p = fileToPart(f);
    if (p) parts.push(p);
  }
  if (parts.length === 0) parts.push({ text: "" });

  logRequest({ proto: "gem", model: gatewayModel, tokens: usage.total, ms: Date.now() - t0, keyLabel: keyLabel(key), ...cost,
    cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

  res.set("x-key-index", String(keyIndex));
  res.json({
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: geminiFinishReason(result.finishReason),
        index: 0,
      },
    ],
    usageMetadata: buildUsageMetadata(usage),
    modelVersion: model,
  });
}

// --- streaming: SSE of GenerateContentResponse chunks (alt=sse) -------------
async function handleGeminiStream(res, model, gatewayModel, genConfig, t0, keyInfo) {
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
  const send = (obj) => {
    writeHeaders();
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const sendParts = (parts, extra = {}) =>
    send({ candidates: [{ content: { role: "model", parts }, index: 0, ...extra }], modelVersion: model });

  // Gemini streams a whole functionCall as one part; the AI SDK streams its
  // args incrementally, so accumulate per call and emit at tool-input-end.
  const accInput = new Map(); // id → partial json string
  const toolName = new Map(); // id → name
  let firstByte = true;

  let stopKeepAlive = () => {};
  try {
    const streamResult = streamText(genConfig);
    // Keep the connection alive through a slow first token (see startSseKeepAlive).
    stopKeepAlive = startSseKeepAlive(res, () => { writeHeaders(); res.write(": ping\n\n"); });
    for await (const part of streamResult.fullStream) {
      const ptype = part.type;
      if (ptype === "error") {
        if (firstByte && !headersWritten) throw part.error;
        const ue = extractUpstreamError(part.error);
        logRequestError({ proto: "gem", status: ue.status, code: ue.code, message: ue.message, keyLabel: keyLabel(key), action: "流中断" });
        send({ error: { code: ue.status, message: clientErrorMessage(ue.status, ue.code, ue.message), status: geminiStatus(ue.status) } });
        continue;
      }
      if (firstByte && (ptype === "text-delta" || ptype === "tool-input-start" || ptype === "file")) {
        firstByte = false;
        stopKeepAlive();
        debugLog(`gem first-byte ${gatewayModel} ${((Date.now() - t0) / 1000).toFixed(2)}s`);
      }
      if (ptype === "text-delta") {
        if (part.text) sendParts([{ text: part.text }]);
      } else if (ptype === "file") {
        // Streamed generated image/file → emit as an inlineData part.
        const p = fileToPart(part.file || part);
        if (p) sendParts([p]);
      } else if (ptype === "tool-input-start") {
        accInput.set(part.id, "");
        toolName.set(part.id, part.toolName);
      } else if (ptype === "tool-input-delta") {
        accInput.set(part.id, (accInput.get(part.id) || "") + (part.delta || ""));
      } else if (ptype === "tool-input-end") {
        const name = toolName.get(part.id);
        if (name) sendParts([{ functionCall: { name, args: safeJson(accInput.get(part.id) || "{}") } }]);
      }
    }

    const providerMeta = await streamResult.providerMetadata;
    const usage = extractUsage(await streamResult.usage, providerMeta);
    const finishReason = geminiFinishReason(await streamResult.finishReason);
    const cost = recordUsage(key, usage, gatewayModel, providerMeta);
    stopKeepAlive();
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    logRequest({ proto: "gem", model: gatewayModel, tokens: usage.total, ms: Date.now() - t0, keyLabel: keyLabel(key), stream: true, ...cost,
      cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });

    // Final chunk: finishReason + usage.
    send({
      candidates: [{ content: { role: "model", parts: [] }, finishReason, index: 0 }],
      usageMetadata: buildUsageMetadata(usage),
      modelVersion: model,
    });
    res.end();
  } catch (e) {
    stopKeepAlive();
    if (isAbortError(e) || res.destroyed) { if (!headersWritten) throw e; return; }
    const { status, message, code } = extractUpstreamError(e);
    logRequestError({ proto: "gem", status, code, message, keyLabel: keyLabel(key) });
    if (!headersWritten) throw e;
    if (!res.writableEnded) {
      send({ error: { code: status, message: clientErrorMessage(status, code, message), status: geminiStatus(status) } });
      res.end();
    }
  }
}

function safeJson(s) {
  try { return typeof s === "string" ? JSON.parse(s || "{}") : (s || {}); } catch { return {}; }
}

// Convert an AI SDK generated file (image-gen models) into a Gemini inlineData
// part. The SDK exposes .base64 / .mediaType getters (raw props base64Data etc.).
function fileToPart(f) {
  if (!f) return null;
  const data = f.base64 ?? f.base64Data;
  if (!data) return null;
  const mime = f.mediaType ?? f.mimeType ?? "image/png";
  return { inlineData: { mimeType: mime, data } };
}

export function registerGeminiRoutes(app) {
  // GET /v1beta/models — native Gemini model list (google/* only).
  app.get("/v1beta/models", geminiAuth, (_req, res) => {
    const models = getModels()
      .filter((m) => m.id.startsWith("google/"))
      .map((m) => ({
        name: "models/" + m.id.slice("google/".length),
        version: "001",
        displayName: m.id.slice("google/".length),
        supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
      }));
    res.json({ models });
  });

  // POST /v1beta/models/{model}:{action}
  //   action ∈ generateContent | streamGenerateContent | countTokens
  // The whole "model:action" arrives as one path segment; split on the last ":".
  app.post("/v1beta/models/:modelAction", geminiAuth, async (req, res) => {
    const raw = req.params.modelAction || "";
    const i = raw.lastIndexOf(":");
    const modelName = i === -1 ? raw : raw.slice(0, i);
    const action = i === -1 ? "generateContent" : raw.slice(i + 1);
    const body = req.body || {};
    const gatewayModel = resolveGeminiModel(modelName);
    const sessionId = getSessionId(req);

    // countTokens: local estimate (no upstream call). Rough char/4 heuristic.
    if (action === "countTokens") {
      const { system, messages } = convertGeminiRequest(body);
      const text = JSON.stringify({ system, messages });
      const totalTokens = Math.max(1, Math.ceil(text.length / 4));
      return res.json({ totalTokens });
    }

    const isStream = action === "streamGenerateContent";
    if (action !== "generateContent" && !isStream) {
      return res.status(400).json({ error: { code: 400, message: `Unsupported method: ${action}`, status: "INVALID_ARGUMENT" } });
    }

    const { system, messages } = convertGeminiRequest(body);
    if (messages.length === 0) {
      return res.status(400).json({ error: { code: 400, message: "contents is required", status: "INVALID_ARGUMENT" } });
    }
    if (getGatewayCount() === 0) {
      return res.status(503).json({ error: { code: 503, message: "No upstream API keys available", status: "UNAVAILABLE" } });
    }

    const aiTools = convertGeminiTools(body);
    const aiToolChoice = convertGeminiToolChoice(body);
    const hasTools = Object.keys(aiTools).length > 0;
    const gc = body.generationConfig || body.generation_config || {};
    const stop = gc.stopSequences || gc.stop_sequences;

    const { signal, cleanup } = abortSignalForRequest(res);

    // google models use upstream auto-prefix caching; keep native `system` at the
    // top level (don't fold into messages) so the cacheable prefix stays stable.
    // No manual breakpoints here for the same reason — but caching:'auto' is
    // still forwarded: this endpoint resolves arbitrary model ids, so a request
    // routed to an explicit-caching provider (Anthropic) should honour the mode.
    // For implicit-caching providers the gateway documents it as a no-op.
    const buildConfig = (gw) => {
      const gatewayOpts = gatewayCacheOptions();
      return {
        model: gw(gatewayModel),
        messages,
        ...(system && { system }),
        ...(hasTools && { tools: aiTools }),
        ...(aiToolChoice && { toolChoice: aiToolChoice }),
        ...(gc.maxOutputTokens && { maxOutputTokens: gc.maxOutputTokens }),
        ...(gc.temperature !== undefined && { temperature: gc.temperature }),
        ...(gc.topP !== undefined && { topP: gc.topP }),
        ...(gc.topK !== undefined && { topK: gc.topK }),
        ...(Array.isArray(stop) && stop.length > 0 && { stopSequences: stop }),
        ...(gatewayOpts && { providerOptions: gatewayOpts }),
        abortSignal: signal,
        // The SDK's default onError is console.error(error), which dumps the
        // whole nested error object (~40 lines) for a single 402. Our own
        // handlers report the failure with context; keep the raw object at
        // debug level only.
        onError: silenceSdkError("gem"),
      };
    };

    const t0 = Date.now();
    const routeOpts = { drain: isDrainModel(gatewayModel), inputTokens: roughInputTokens(body) };
    try {
      if (isStream) {
        await streamWithFailover(res, (entry) =>
          handleGeminiStream(res, modelName, gatewayModel, buildConfig(entry.gw), t0, entry)
        , sessionId, routeOpts);
      } else {
        await runWithFailover((entry) =>
          handleGeminiSync(res, modelName, gatewayModel, buildConfig(entry.gw), t0, entry)
        , sessionId, routeOpts);
      }
    } catch (e) {
      if (isAbortError(e) || signal.aborted) {
        debugLog(`gem 客户端断开/超时，已中止上游 (${modelName})`);
        return;
      }
      const { status, message, code } = extractUpstreamError(e);
      logRequestError({ proto: "gem", status, code, message });
      if (!res.headersSent) {
        res.status(status).json({ error: { code: status, message: clientErrorMessage(status, code, message), status: geminiStatus(status) } });
      }
    } finally {
      cleanup();
    }
  });
}

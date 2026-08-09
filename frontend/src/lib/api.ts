/**
 * API client.
 *
 * One place that knows about auth, base URL and error shape. Every panel calls
 * through here so a 401 can be handled globally (drop the token, show the login
 * screen) instead of each panel inventing its own handling.
 */

const TOKEN_KEY = "c2a.token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(t: string) {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: unknown) {
    super(errorText(message, status));
    this.status = status;
  }
}

/**
 * Coerce whatever the server returned into a readable string.
 *
 * Two error shapes are in play and they disagree:
 *   pool  → {"error": "message text"}                     (string)
 *   relay → {"error": {"message": "...", "type": "..."}}  (object)
 *
 * Passing the object straight to `new Error()` renders "[object Object]" in the
 * UI, which tells the user nothing at exactly the moment they need detail.
 */
function errorText(raw: unknown, status?: number): string {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, any>;
    // Anthropic/OpenAI style: {error: {message, type, code}}
    const nested = o.error ?? o;
    if (typeof nested === "string" && nested.trim()) return nested;
    if (nested && typeof nested === "object") {
      const msg = nested.message ?? nested.detail ?? nested.reason;
      if (typeof msg === "string" && msg.trim()) {
        return nested.type && nested.type !== "error" ? `${msg} (${nested.type})` : msg;
      }
    }
    try {
      const json = JSON.stringify(raw);
      if (json && json !== "{}") return json.slice(0, 200);
    } catch { /* fall through */ }
  }
  return status ? `请求失败 (HTTP ${status})` : "请求失败";
}

/** Set by the app so any 401 anywhere can bounce the user to login. */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });

  if (res.status === 401) {
    setToken("");
    onUnauthorized?.();
    throw new ApiError(401, "未授权，请重新登录");
  }

  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (!res.ok) throw new ApiError(res.status, text.slice(0, 200));
    return text as unknown as T;
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? data);
  return data as T;
}

const get = <T,>(p: string) => request<T>(p);
const post = <T,>(p: string, body?: unknown) =>
  request<T>(p, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T,>(p: string, body: unknown) =>
  request<T>(p, { method: "PUT", body: JSON.stringify(body) });
const del = <T,>(p: string) => request<T>(p, { method: "DELETE" });

/** One decoded delta from a streaming chat completion. */
export interface ChatStreamDelta {
  content?: string;
  /** Extended-thinking text. The relay forwards it as `reasoning_content`,
   *  the de-facto field used by DeepSeek / Zhipu / OpenRouter. */
  reasoning?: string;
  finishReason?: string;
  usage?: { total_tokens?: number };
}

/**
 * Stream /v1/chat/completions.
 *
 * `request()` is not reused here because it buffers the whole body via
 * res.json() — which defeats streaming entirely. This reads the body as it
 * arrives and parses SSE frames incrementally.
 *
 * @returns an abort function; calling it cancels the in-flight request.
 */
export function chatStream(
  body: unknown,
  onDelta: (d: ChatStreamDelta) => void,
  onDone: (err?: Error) => void,
): () => void {
  const controller = new AbortController();
  const token = getToken();

  (async () => {
    try {
      const res = await fetch("/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ ...(body as object), stream: true }),
      });

      if (!res.ok) {
        // Errors come back as a normal JSON body even on a streaming request.
        let msg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          msg = j?.error?.message ?? j?.message ?? msg;
        } catch { /* keep the status line */ }
        throw new Error(msg);
      }
      if (!res.body) throw new Error("响应没有可读流");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        // SSE frames are separated by a blank line. Keep the trailing partial
        // frame in the buffer — chunk boundaries do not respect frames.
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";

        for (const frame of frames) {
          const line = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const json = JSON.parse(payload);
            const choice = json.choices?.[0];
            const delta = choice?.delta ?? {};
            onDelta({
              content: delta.content,
              reasoning: delta.reasoning_content,
              finishReason: choice?.finish_reason ?? undefined,
              usage: json.usage,
            });
          } catch {
            // A malformed frame must not kill the stream.
          }
        }
      }
      onDone();
    } catch (e: any) {
      // An abort is a user action, not a failure.
      if (e?.name === "AbortError") onDone();
      else onDone(e instanceof Error ? e : new Error(String(e)));
    }
  })();

  return () => controller.abort();
}

// ---------- types ----------

export interface Stats {
  total: number; active: number; pending: number;
  failed: number; disabled: number; exhausted: number; credits: number;
}

/**
 * Compact device fingerprint, as summarised by the pool API.
 *
 * null for accounts registered before fingerprints were persisted — the UI
 * distinguishes that from "device present" rather than showing empty fields.
 */
export interface AccountDevice {
  visitorId: string;
  platform: string;
  screen: string;
  gpu: string;
  timezone: string;
  cores: number | null;
  memory: number | null;
}

export interface Account {
  id: number; email: string; name: string; ctx_key: string;
  credits: number; status: string; error: string;
  org_id: string; created_at: string; updated_at: string;
  last_used_at: string | null; has_cookies: boolean;
  device: AccountDevice | null;
}

export interface KeyCredit { key: string; credits: number }

export interface KeyUsage {
  masked_key: string; account_id: number | null; requests: number;
  prompt_tokens: number; completion_tokens: number; total_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number;
  credits_spent: number; credits_left: number; cost_usd: number; updated_at: string;
}

export interface UsageSample {
  ts: string; requests: number; total_tokens: number;
  cache_read_tokens: number; cost_usd: number;
}

export interface UsageResponse {
  per_key: KeyUsage[];
  total: Record<string, number>;
  samples: UsageSample[];
  window_hours: number;
  total_balance: number;
}

export interface JobState {
  id: string | null; running: boolean; mode: string | null;
  total: number; done: number; succeeded: number; failed: number;
  startedAt?: number; endedAt?: number; targetCredits?: number; currentCredits?: number;
}

export interface AutofillStatus {
  enabled: boolean; minCredits: number; targetCredits: number;
  dailyCap: number; maxPerRun: number; window: string; inWindow: boolean;
  currentCredits: number; registeredToday: number;
  lastCheck: number | null; lastSkip: string;
  lastStarted: number | null; lastTarget: number | null;
  consecutiveFailures: number; backoffUntil: number | null;
}

export interface MailSettings {
  mail: {
    provider: string; baseUrl: string; domain: string; expiresIn: number;
    adminAuth: string; apiKey: string; adminAuthSet: boolean; apiKeySet: boolean;
  };
  registrar: {
    concurrency: number; keyName: string; accountPassword: string;
    accountPasswordSet: boolean; otpTimeoutSec: number; skipOtp: boolean;
    maxRetries: number; powEnabled: boolean;
  };
  status: { mailReady: boolean; mailDescribe: string; mailError: string };
  cache: CacheSettings;
}

/** Relay prompt-cache strategy. See src/config.mjs for the semantics. */
export interface CacheSettings {
  mode: "manual" | "auto" | "off";
  /** Manual mode only, seconds: 300 (5m) or 3600 (1h). */
  ttlStable: number;
  ttlTail: number;
  /** Auto mode only — the gateway applies one lifetime to every breakpoint. */
  autoTtl: "5m" | "1h";
}

export interface Proxy {
  id: number; url: string; state: string; exit_ip: string;
  latency_ms: number | null; last_check_at: string | null; last_error: string;
  success_count: number; failure_count: number; cooldown_until: string | null; enabled: number;
  consecutive_failures: number;
  /** Seconds of cooldown remaining, precomputed server-side. */
  coolingSec: number;
}

export interface RelayHealth {
  status: string; gateway: string; models: number; keys: number;
  strategy: string; total_requests: number;
  sentinel: { enabled: boolean; state: string; since: number | null; mail: boolean; webhook: string | null };
}

/** A tier in a volume-based price ladder (e.g. cheaper below 128k tokens). */
export interface PriceTier { cost: string; min: number; max?: number }

/**
 * Pricing as the upstream reports it. The shape varies by model type, and only
 * `input`/`output` are always present — for image/video/speech models those two
 * are often "0" and the real cost lives in one of the specialised fields, so a
 * UI that reads only input/output would show them all as free.
 */
export interface CatalogPricing {
  input: string;
  output: string;
  input_cache_read?: string;
  input_cache_write?: string;
  input_tiers?: PriceTier[];
  output_tiers?: PriceTier[];
  input_cache_read_tiers?: PriceTier[];
  input_cache_write_tiers?: PriceTier[];
  /** Flat price per generated image. */
  image?: string;
  /** Per-second cost, keyed by output resolution. */
  video_duration_pricing?: Array<{ resolution: string; cost_per_second: string }>;
  video_token_pricing?: { tiers?: unknown[] };
  speech_input_character_cost?: string;
  transcription_duration_cost_per_second?: string;
}

export interface CatalogModel {
  id: string;
  name: string;
  description: string;
  modelType: "language" | "image" | "video" | "embedding" | "speech" | "transcription" | "reranking";
  tags?: string[];
  /** `provider` here is who actually hosts it (bedrock/vertex/…), which can
   *  differ from the brand in `id`. */
  specification?: { provider?: string; modelId?: string; type?: string };
  pricing: CatalogPricing;
}

export interface RelayUsage {
  uptime_seconds: number; keys: number; strategy: string;
  cache_summary: Record<string, any>;
  per_model: Record<string, any>;
  per_key: Record<string, any>;
  total: Record<string, number>;
}

// ---------- endpoints ----------

export const api = {
  poolHealth: () => get<{ status: string; auth_required: boolean; mail_configured: boolean }>("/api/health"),
  login: (password: string) => post<{ token: string; open: boolean }>("/api/login", { password }),

  stats: () => get<Stats>("/api/stats"),
  accounts: (status?: string) =>
    get<{ accounts: Account[]; count: number }>(`/api/accounts${status ? `?status=${status}` : ""}`),
  deleteAccount: (id: number) => del<{ deleted: number }>(`/api/accounts/${id}`),
  deleteByStatus: (status: string) => del<{ deleted: number }>(`/api/accounts?status=${status}`),

  keys: () => get<{ keys: string[]; count: number }>("/api/keys"),
  keysDetail: () => get<{ keys: KeyCredit[]; count: number }>("/api/keys?format=detail"),

  refreshCredits: (id: number) => post<{ credits: number; outcome: string }>(`/api/accounts/${id}/refresh-credits`),
  refreshAll: () => post<Record<string, number>>("/api/credits/refresh"),
  restoreFunded: () => post<{ restored: number }>("/api/credits/restore"),

  register: (body: { count?: number; target_credits?: number; target_usd?: number }) =>
    post<JobState>("/api/register", body),
  jobStatus: () => get<JobState>("/api/register/status"),
  cancelJob: () => post<{ cancelled: boolean }>("/api/register/cancel"),

  usage: (hours = 24) => get<UsageResponse>(`/api/usage?hours=${hours}`),

  proxies: () => get<{
    enabled: boolean; describe: string; proxies: Proxy[];
    cooldownSec: number; maxCooldownSec: number; maxFailures: number;
  }>("/api/proxies"),
  resetProxyCooldown: (id?: number) =>
    post<{ reset: number }>("/api/proxies/reset-cooldown", id === undefined ? {} : { id }),
  enableProxy: (id: number) => post<{ enabled: boolean }>(`/api/proxies/${id}/enable`),
  saveProxies: (body: { urls?: string[]; enabled?: boolean }) => put<any>("/api/proxies", body),
  checkProxies: () => post<{ total: number; alive: number; results: any[] }>("/api/proxies/check"),
  pruneProxies: () => post<{ removed: number }>("/api/proxies/prune"),

  autofillStatus: () => get<AutofillStatus>("/api/autofill/status"),
  autofillCheck: () => post<{ started: boolean; skip: string; status: AutofillStatus }>("/api/autofill/check"),
  saveAutofill: (body: Partial<AutofillStatus>) => put<AutofillStatus>("/api/autofill", body),

  cacheStats: () => get<{ snapshots: any[] }>("/api/cache"),

  settings: () => get<MailSettings>("/api/settings"),
  saveSettings: (body: unknown) => put<MailSettings>("/api/settings", body),
  testMail: (mail: unknown) =>
    post<{ ok: boolean; address?: string; describe?: string; error?: string; ms: number }>(
      "/api/settings/test-mail", { mail },
    ),

  // relay-side
  relayHealth: () => get<RelayHealth>("/health"),
  relayUsage: () => get<RelayUsage>("/v1/usage"),
  /**
   * Mirrors what src/gateway.mjs#toOpenAIModel emits. `type` is the upstream
   * modelType ("language" | "embedding" | "image" | "video" | "speech" |
   * "transcription" | "reranking") and matters: only language models can serve
   * /v1/chat/completions, and the catalog is roughly a third non-language.
   */
  models: () =>
    get<{ data: Array<{ id: string; owned_by?: string; name?: string; type?: string }> }>("/v1/models"),
  /** Full upstream catalog: pricing, tags, hosting provider. Console-only. */
  catalog: () => get<{ count: number; data: CatalogModel[] }>("/v1/models/catalog"),
  chat: (body: unknown) => post<any>("/v1/chat/completions", body),
  chatStream,
};

/** Subscribe to the registration SSE stream. Returns an unsubscribe fn. */
export function streamJob(
  onEvent: (e: { event: string; data: any }) => void,
  onDone: () => void,
): () => void {
  // EventSource can't send an Authorization header, so the token rides as a
  // query param — the pool router accepts either.
  const token = getToken();
  const url = `/api/register/stream${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  const es = new EventSource(url);
  // Drop events already seen.
  //
  // The endpoint replays its whole backlog on connect, so any reconnect
  // re-delivers earlier lines — and a reconnect does happen in practice:
  // starting a job attaches once, then the `job.running` effect tears that
  // down and attaches again, so the first few lines arrived twice. Every event
  // carries a monotonic `seq` as its SSE id, which makes dedup exact rather
  // than relying on the attach sequence being perfect.
  let lastSeq = -1;
  for (const kind of ["start", "log", "progress", "done"]) {
    es.addEventListener(kind, (ev) => {
      const msg = ev as MessageEvent;
      const seq = Number(msg.lastEventId);
      if (Number.isFinite(seq)) {
        if (seq <= lastSeq) return;
        lastSeq = seq;
      }
      let data: any = null;
      try { data = JSON.parse(msg.data); } catch { /* keep null */ }
      onEvent({ event: kind, data });
      if (kind === "done") { es.close(); onDone(); }
    });
  }
  es.onerror = () => { es.close(); onDone(); };
  return () => es.close();
}

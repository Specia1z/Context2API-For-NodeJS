import { useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Empty, Spinner,
} from "@/components/shared";
import { cn } from "@/lib/utils";
import {
  Search, Send, Copy, Check, X, Terminal, Zap, AlertTriangle, Clock, Hash,
  Brain, ChevronRight, Square,
} from "lucide-react";

/**
 * Model types the chat endpoint can actually serve.
 *
 * /v1/models returns the full upstream catalog — 315 entries, of which 107 are
 * embedding / image / video / speech / transcription / reranking models. The
 * previous version listed all of them as equally selectable, so picking an
 * embedding model produced a guaranteed 400:
 *   "… is an embedding model, not a language model."
 * Anything not marked `language` is filtered out of the picker by default and
 * flagged when shown, so the list only offers what can work.
 */
const CHAT_TYPES = new Set(["language", undefined, ""]);

function isChatModel(m: { type?: string }) {
  return CHAT_TYPES.has(m.type as string);
}

/** Provider prefix, e.g. "anthropic/claude-opus-5" → "anthropic". */
function providerOf(id: string) {
  return id.includes("/") ? id.split("/")[0] : "other";
}

export default function Playground({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const { data: models, loading } = usePoll(api.models, 0);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<string>("all");
  const [showAll, setShowAll] = useState(false);
  const [model, setModel] = useState("anthropic/claude-haiku-4.5");
  const [prompt, setPrompt] = useState("用一句话解释什么是 API 网关");
  const [reply, setReply] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [reasoningOpen, setReasoningOpen] = useState(true);
  const [thinkOn, setThinkOn] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [meta, setMeta] = useState<{ tokens: number; ms: number; finish?: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<null | (() => void)>(null);

  const all = models?.data ?? [];

  /** Provider tabs, ordered by how many chat models each contributes. */
  const providers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of all) {
      if (!showAll && !isChatModel(m)) continue;
      const p = providerOf(m.id);
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [all, showAll]);

  const list = useMemo(() => {
    let items = showAll ? all : all.filter(isChatModel);
    if (provider !== "all") items = items.filter((m) => providerOf(m.id) === provider);
    const q = query.trim().toLowerCase();
    if (q) items = items.filter((m) => m.id.toLowerCase().includes(q));
    return items;
  }, [all, provider, query, showAll]);

  const selected = all.find((m) => m.id === model);
  const selectedUnsupported = !!selected && !isChatModel(selected);
  const hiddenCount = all.length - all.filter(isChatModel).length;

  /** Body shared by the request and the copyable curl command. */
  const requestBody = () => ({
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: 1024,
    // Only sent when the toggle is on. The relay maps this onto whichever
    // shape the target provider understands (anthropic.thinking vs
    // openai.reasoningEffort) — see src/openai.mjs.
    ...(thinkOn && { reasoning: { effort: "low" } }),
  });

  const send = () => {
    setReply("");
    setReasoning("");
    setMeta(null);
    setErrorMsg("");
    setReasoningOpen(true);
    setStreaming(true);

    const t0 = performance.now();
    let tokens = 0;
    let finish: string | undefined;

    abortRef.current = api.chatStream(
      requestBody(),
      (d) => {
        // Appended per delta rather than accumulated in a local — React needs
        // the state update to render each chunk as it lands.
        if (d.reasoning) setReasoning((r) => r + d.reasoning);
        if (d.content) setReply((c) => c + d.content);
        if (d.finishReason) finish = d.finishReason;
        if (d.usage?.total_tokens) tokens = d.usage.total_tokens;
      },
      (err) => {
        setStreaming(false);
        abortRef.current = null;
        setMeta({ tokens, ms: Math.round(performance.now() - t0), finish });
        if (err) {
          // Rendered inline as well as toasted: this page exists to diagnose
          // failures, and a toast disappears before a 400 can be read.
          setErrorMsg(err.message);
          notify("err", err.message);
        } else {
          // Collapse the reasoning once the answer is in — it has served its
          // purpose and the answer should be what is on screen.
          setReasoningOpen(false);
        }
      },
    );
  };

  const stop = () => {
    abortRef.current?.();
    abortRef.current = null;
    setStreaming(false);
  };

  const curl = `curl ${location.origin}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify(requestBody())}'`;

  const copyCurl = async () => {
    await navigator.clipboard.writeText(curl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
    notify("ok", "已复制 curl 命令");
  };

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card className="flex flex-col lg:col-span-1">
        <CardHeader>
          <CardTitle>
            模型
            <span className="ml-1.5 font-normal text-muted-foreground">{list.length}</span>
          </CardTitle>
          {loading && <Spinner />}
        </CardHeader>
        <CardBody className="space-y-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              className="h-8 w-full rounded-md border bg-transparent pl-8 pr-7 text-[12px] outline-none focus:border-primary/50"
              placeholder="筛选模型…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button onClick={() => setQuery("")} aria-label="清除筛选"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                <X className="size-3" />
              </button>
            )}
          </div>

          {/* 315 models across 20+ providers is unusable as one flat list. */}
          <div className="flex flex-wrap gap-1">
            <button
              onClick={() => setProvider("all")}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] transition-colors",
                provider === "all" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              全部
            </button>
            {providers.slice(0, 8).map(([p, n]) => (
              <button
                key={p}
                onClick={() => setProvider(provider === p ? "all" : p)}
                className={cn(
                  "rounded-md px-2 py-0.5 text-[11px] transition-colors",
                  provider === p ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {p} <span className="opacity-60">{n}</span>
              </button>
            ))}
          </div>

          <div className="-mx-1 max-h-[420px] space-y-0.5 overflow-y-auto px-1">
            {!list.length ? (
              <Empty>没有匹配的模型</Empty>
            ) : (
              list.map((m) => {
                const active = model === m.id;
                const chat = isChatModel(m);
                return (
                  <button
                    key={m.id}
                    onClick={() => setModel(m.id)}
                    title={m.id}
                    className={cn(
                      "flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors",
                      active ? "bg-primary/15 text-primary" : "hover:bg-muted/60",
                    )}
                  >
                    <span className={cn("min-w-0 flex-1 truncate font-mono text-[11px]", active && "font-medium")}>
                      {m.id.split("/").pop()}
                    </span>
                    {!chat && (
                      <span className="shrink-0 rounded bg-warning/15 px-1 text-[9px] text-warning">
                        {m.type}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {hiddenCount > 0 && (
            <button
              onClick={() => setShowAll(!showAll)}
              className="w-full border-t pt-2 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {showAll
                ? `隐藏 ${hiddenCount} 个非对话模型`
                : `显示全部（含 ${hiddenCount} 个嵌入/图像/语音等非对话模型）`}
            </button>
          )}
        </CardBody>
      </Card>

      <div className="space-y-4 lg:col-span-2">
        <Card>
          <CardHeader>
            <CardTitle>接口测试</CardTitle>
            <Button size="sm" variant="ghost" onClick={copyCurl}>
              {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />} 复制 curl
            </Button>
          </CardHeader>
          <CardBody className="space-y-3">
            <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
              <span className="shrink-0 text-[11px] uppercase tracking-wider text-muted-foreground">模型</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{model}</span>
              {selected?.type && (
                <StatusBadge tone={selectedUnsupported ? "warn" : "default"}>{selected.type}</StatusBadge>
              )}
            </div>

            {/* Warn before the request, not after the 400 comes back. */}
            {selectedUnsupported && (
              <div className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-[11px] leading-relaxed text-warning">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  该模型类型为 <span className="font-medium">{selected?.type}</span>，
                  不支持对话补全接口，发送将返回 400。此处仅用于查看其存在性。
                </span>
              </div>
            )}

            <textarea
              className="h-24 w-full resize-y rounded-lg border bg-transparent p-3 text-[13px] leading-relaxed outline-none focus:border-primary/50"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="输入提示词…"
              onKeyDown={(e) => {
                // Ctrl/Cmd+Enter sends — the convention for a multiline field
                // where plain Enter must still insert a newline.
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && prompt.trim() && !streaming) send();
              }}
            />

            <div className="flex flex-wrap items-center gap-3">
              {streaming ? (
                <Button variant="danger" onClick={stop}>
                  <Square className="size-3.5" /> 停止
                </Button>
              ) : (
                <Button variant="primary" onClick={send} disabled={!prompt.trim()}>
                  <Send className="size-3.5" /> 发送
                </Button>
              )}
              {/* Thinking is opt-in: it costs extra tokens and most models
                  ignore the flag entirely, so defaulting it on would bill for
                  nothing on the majority of the catalog. */}
              <button
                onClick={() => setThinkOn(!thinkOn)}
                disabled={streaming}
                className={cn(
                  "flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] transition-colors disabled:opacity-50",
                  thinkOn
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "text-muted-foreground hover:text-foreground",
                )}
                title="启用扩展思考（仅部分模型支持）"
              >
                <Brain className="size-3.5" /> 思考
              </button>
              <span className="text-[11px] text-muted-foreground">⌘/Ctrl + Enter</span>
              {meta && !errorMsg && (
                <div className="ml-auto flex items-center gap-3 text-[11px] text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Hash className="size-3" /><span className="tnum">{meta.tokens}</span> tokens
                  </span>
                  <span className="flex items-center gap-1">
                    <Clock className="size-3" /><span className="tnum">{meta.ms}</span> ms
                  </span>
                  {meta.finish && (
                    <span className="flex items-center gap-1"><Zap className="size-3" />{meta.finish}</span>
                  )}
                </div>
              )}
            </div>

            {/*
              Reasoning renders in its own collapsible block ABOVE the answer,
              mirroring the order the model produces it. It auto-expands while
              streaming so you can watch it think, then collapses once the
              answer arrives — the thinking is process, the answer is result.
            */}
            {reasoning && (
              <div className="overflow-hidden rounded-lg border border-primary/20 bg-primary/[0.03]">
                <button
                  onClick={() => setReasoningOpen(!reasoningOpen)}
                  className="flex w-full items-center gap-1.5 px-3 py-2 text-left transition-colors hover:bg-primary/5"
                >
                  <ChevronRight className={cn(
                    "size-3.5 text-primary transition-transform",
                    reasoningOpen && "rotate-90",
                  )} />
                  <Brain className="size-3.5 text-primary" />
                  <span className="text-[12px] font-medium text-primary">思考过程</span>
                  <span className="tnum text-[11px] text-muted-foreground">
                    {reasoning.length} 字
                  </span>
                  {streaming && !reply && (
                    <span className="ml-auto flex items-center gap-1 text-[11px] text-muted-foreground">
                      <span className="pulse-live size-1.5 rounded-full bg-primary" /> 思考中
                    </span>
                  )}
                </button>
                {reasoningOpen && (
                  <div className="max-h-[240px] overflow-y-auto border-t border-primary/15 px-3 py-2">
                    <div className="whitespace-pre-wrap text-[12px] leading-relaxed text-muted-foreground">
                      {reasoning}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="min-h-[220px] rounded-lg border bg-muted/30 p-3">
              {errorMsg ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-destructive">
                    <AlertTriangle className="size-3.5" /> 请求失败
                    {meta && <span className="tnum font-normal text-muted-foreground">· {meta.ms}ms</span>}
                  </div>
                  <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-destructive/90">
                    {errorMsg}
                  </pre>
                </div>
              ) : reply ? (
                <div className="whitespace-pre-wrap text-[13px] leading-relaxed">
                  {reply}
                  {/* Caret marks the live edge of the stream. */}
                  {streaming && (
                    <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-primary align-middle" />
                  )}
                </div>
              ) : streaming ? (
                <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
                  <Spinner /> {reasoning ? "思考中…" : "等待响应…"}
                </span>
              ) : (
                <div className="flex h-full min-h-[196px] flex-col items-center justify-center gap-2">
                  <Terminal className="size-6 text-muted-foreground/30" />
                  <span className="text-[12px] text-muted-foreground">响应将显示在这里</span>
                </div>
              )}
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader><CardTitle>客户端接入</CardTitle></CardHeader>
          <CardBody className="grid gap-3 md:grid-cols-3">
            {[
              {
                name: "Claude Code",
                env: `export ANTHROPIC_BASE_URL=${location.origin}\nexport ANTHROPIC_AUTH_TOKEN=<RELAY_API_KEY>`,
              },
              {
                name: "OpenAI / Codex",
                env: `export OPENAI_BASE_URL=${location.origin}/v1\nexport OPENAI_API_KEY=<RELAY_API_KEY>`,
              },
              {
                name: "Gemini",
                env: `export GOOGLE_GEMINI_BASE_URL=${location.origin}\nexport GEMINI_API_KEY=<RELAY_API_KEY>`,
              },
            ].map((c) => (
              <div key={c.name} className="min-w-0 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium">{c.name}</span>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(c.env);
                      notify("ok", `已复制 ${c.name} 配置`);
                    }}
                    className="text-muted-foreground transition-colors hover:text-foreground"
                    aria-label={`复制 ${c.name} 配置`}
                  >
                    <Copy className="size-3" />
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border bg-muted/30 p-2.5 text-[10px] leading-relaxed">
                  {c.env}
                </pre>
              </div>
            ))}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}

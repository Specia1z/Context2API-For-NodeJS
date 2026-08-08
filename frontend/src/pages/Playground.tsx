import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import { Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Empty, Spinner } from "@/components/shared";
import { Search, Send, Copy, Check } from "lucide-react";

export default function Playground({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const { data: models, loading } = usePoll(api.models, 0);
  const [query, setQuery] = useState("");
  const [model, setModel] = useState("anthropic/claude-haiku-4.5");
  const [prompt, setPrompt] = useState("用一句话解释什么是 API 网关");
  const [reply, setReply] = useState("");
  const [meta, setMeta] = useState<{ tokens: number; ms: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, run } = useAction((m) => notify("err", m));

  const list = useMemo(() => {
    const all = models?.data ?? [];
    const q = query.trim().toLowerCase();
    return q ? all.filter((m) => m.id.toLowerCase().includes(q)) : all;
  }, [models, query]);

  const send = () =>
    run(async () => {
      setReply("");
      setMeta(null);
      const t0 = performance.now();
      const res = await api.chat({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 512,
      });
      setReply(res?.choices?.[0]?.message?.content ?? "(空响应)");
      setMeta({ tokens: res?.usage?.total_tokens ?? 0, ms: Math.round(performance.now() - t0) });
    });

  const copyCurl = async () => {
    const cmd = `curl ${location.origin}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ model, messages: [{ role: "user", content: prompt }] })}'`;
    await navigator.clipboard.writeText(cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="grid gap-3 lg:grid-cols-3">
      <Card className="lg:col-span-1">
        <CardHeader>
          <CardTitle>模型（{list.length}）</CardTitle>
          {loading && <Spinner />}
        </CardHeader>
        <CardBody className="space-y-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input className="pl-8" placeholder="筛选模型…" value={query}
              onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="max-h-[460px] space-y-0.5 overflow-y-auto">
            {!list.length ? (
              <Empty>没有匹配的模型</Empty>
            ) : (
              list.map((m) => (
                <button
                  key={m.id}
                  onClick={() => setModel(m.id)}
                  className={`w-full truncate rounded-md px-2 py-1.5 text-left font-mono text-[11px] transition-colors ${
                    model === m.id
                      ? "bg-primary text-black"
                      : "hover:bg-accent"
                  }`}
                  title={m.id}
                >
                  {m.id}
                </button>
              ))
            )}
          </div>
        </CardBody>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle>接口测试</CardTitle>
          <Button size="sm" variant="ghost" onClick={copyCurl}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} 复制 curl
          </Button>
        </CardHeader>
        <CardBody className="space-y-3">
          <div className="rounded-lg border bg-background px-3 py-2 font-mono text-xs text-muted-foreground">
            {model}
          </div>
          <textarea
            className="h-24 w-full rounded-lg border bg-background p-3 text-sm focus:border-[var(--primary)] focus:outline-none"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="输入提示词…"
          />
          <div className="flex items-center gap-2">
            <Button variant="primary" loading={busy} onClick={send} disabled={!prompt.trim()}>
              <Send className="size-3.5" /> 发送
            </Button>
            {meta && (
              <span className="tnum text-xs text-muted-foreground">
                {meta.tokens} tokens · {meta.ms}ms
              </span>
            )}
          </div>

          <div className="min-h-[220px] whitespace-pre-wrap rounded-lg border bg-background p-3 text-sm">
            {busy ? (
              <span className="flex items-center gap-2 text-muted-foreground"><Spinner /> 请求中…</span>
            ) : reply ? (
              reply
            ) : (
              <span className="text-muted-foreground">响应将显示在这里</span>
            )}
          </div>
        </CardBody>
      </Card>

      <Card className="lg:col-span-3">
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
            <div key={c.name} className="space-y-1.5">
              <div className="flex items-center gap-1.5">
                <StatusBadge tone="info">{c.name}</StatusBadge>
              </div>
              <pre className="overflow-x-auto rounded-lg border bg-background p-3 text-[11px] leading-relaxed">
                {c.env}
              </pre>
            </div>
          ))}
        </CardBody>
      </Card>
    </div>
  );
}

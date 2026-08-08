import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Empty, Spinner,
} from "@/components/shared";
import { fmtNum, fmtUsd, relTime, cn } from "@/lib/utils";
import { ArrowDown, ArrowUp, Search, X, ArrowUpDown } from "lucide-react";

/** Sortable columns in the per-key table. */
type SortKey = "total_tokens" | "requests" | "cost_usd" | "credits_left" | "hit";

/**
 * Cache hit rate for one key.
 *
 * `prompt_tokens` is the denominator the relay itself uses, so this matches
 * what /v1/usage reports rather than inventing a second definition.
 */
function hitRate(k: { cache_read_tokens: number; prompt_tokens: number }) {
  return k.prompt_tokens > 0 ? (k.cache_read_tokens / k.prompt_tokens) * 100 : 0;
}

/**
 * A headline figure.
 *
 * The old summary rendered eight of these in a 2-column grid of identical
 * bordered boxes, which gave "总请求" the same weight as "累计花费" and made
 * the block read as a form rather than a summary. These are now a single row
 * of borderless stats separated by rules — cheaper visually, and the eye can
 * scan the numbers without stepping over eight boxes.
 */
function Stat({ label, value, hint, tone }: {
  label: string; value: string; hint?: string; tone?: "success" | "warn";
}) {
  return (
    <div className="min-w-0 flex-1 px-4 py-3 first:pl-0 last:pr-0">
      <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </div>
      <div className={cn(
        "tnum mt-1 truncate text-[19px] font-semibold leading-none tracking-tight",
        tone === "success" && "text-success",
        tone === "warn" && "text-warning",
      )}>
        {value}
      </div>
      {hint && <div className="mt-1 truncate text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  );
}

/** Column header with optional sort control. */
function Th({ children, className, sort, active, dir, onSort }: {
  children?: React.ReactNode; className?: string;
  sort?: SortKey; active?: boolean; dir?: "asc" | "desc"; onSort?: (k: SortKey) => void;
}) {
  const base = "px-4 py-2.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground";
  if (!sort) return <th className={cn(base, "text-left", className)}>{children}</th>;
  return (
    <th className={cn(base, className)}>
      <button
        onClick={() => onSort?.(sort)}
        className={cn(
          "inline-flex items-center gap-1 transition-colors hover:text-foreground",
          active && "text-foreground",
        )}
      >
        {children}
        {active
          ? (dir === "desc" ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />)
          : <ArrowUpDown className="size-3 opacity-30" />}
      </button>
    </th>
  );
}

export default function Usage() {
  const usage = usePoll(() => api.usage(24), 10_000);
  const relay = usePoll(api.relayUsage, 10_000);
  const u = usage.data;
  const r = relay.data;

  const [sort, setSort] = useState<SortKey>("total_tokens");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [query, setQuery] = useState("");

  const onSort = (k: SortKey) => {
    if (k === sort) setDir(dir === "desc" ? "asc" : "desc");
    else { setSort(k); setDir("desc"); }
  };

  const keys = useMemo(() => {
    let list = [...(u?.per_key ?? [])];
    const q = query.trim().toLowerCase();
    if (q) list = list.filter((k) => k.masked_key.toLowerCase().includes(q));
    const val = (k: (typeof list)[number]) => (sort === "hit" ? hitRate(k) : (k[sort] as number));
    return list.sort((a, b) => (dir === "desc" ? val(b) - val(a) : val(a) - val(b)));
  }, [u, sort, dir, query]);

  // Share-of-total is measured against the largest key so the bars fill the
  // column; against the sum they would all be slivers once the pool is large.
  const maxTokens = useMemo(
    () => Math.max(1, ...(u?.per_key ?? []).map((k) => k.total_tokens)),
    [u],
  );

  const models = useMemo(() => {
    return Object.entries(r?.per_model ?? {})
      .map(([name, v]: [string, any]) => ({
        full: name,
        name: name.split("/").pop() ?? name,
        provider: name.includes("/") ? name.split("/")[0] : "",
        tokens: v.totalTokens ?? 0,
        requests: v.requests ?? 0,
        hit: Number(v.cacheHitRatePct ?? 0),
        cost: Number(v.costUsd ?? 0),
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 10);
  }, [r]);

  const maxModelTokens = Math.max(1, ...models.map((m) => m.tokens));
  const claude = r?.cache_summary?.claude;
  const totalCacheRead = u?.total?.cache_read_tokens ?? 0;
  const totalCacheWrite = u?.total?.cache_write_tokens ?? 0;

  return (
    <div className="space-y-4">
      {/* One horizontal band of figures instead of a grid of eight boxes. */}
      <Card>
        <CardBody className="flex flex-wrap divide-x divide-border pt-4">
          <Stat label="总请求" value={fmtNum(u?.total?.requests)} />
          <Stat label="总 Token" value={fmtNum(u?.total?.total_tokens)}
            hint={`入 ${fmtNum(u?.total?.prompt_tokens)} · 出 ${fmtNum(u?.total?.completion_tokens)}`} />
          <Stat label="累计花费" value={fmtUsd(u?.total?.cost_usd)} />
          <Stat
            label="缓存命中"
            value={claude?.cacheHitRatePct != null ? `${claude.cacheHitRatePct.toFixed(1)}%` : "—"}
            hint={`读 ${fmtNum(totalCacheRead)} · 写 ${fmtNum(totalCacheWrite)}`}
            tone={(claude?.cacheHitRatePct ?? 0) > 40 ? "success" : undefined}
          />
          <Stat label="池内余额" value={fmtNum(u?.total_balance)} hint="积分" />
        </CardBody>
      </Card>

      <div className="grid gap-4 lg:grid-cols-5">
        {/*
          The model chart was a recharts vertical BarChart, which needed a
          130px axis gutter for labels and still could not show requests, cost
          and hit rate together. A plain list does all of that in less space
          and stays readable at ten rows.
        */}
        <Card className="lg:col-span-3">
          <CardHeader>
            <CardTitle>模型用量</CardTitle>
            {relay.loading ? <Spinner /> : <StatusBadge tone="default">Top {models.length}</StatusBadge>}
          </CardHeader>
          <CardBody>
            {!models.length ? (
              <Empty>暂无模型用量数据</Empty>
            ) : (
              <div className="space-y-2.5">
                {models.map((m) => (
                  <div key={m.full} className="group">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate text-[13px] font-medium" title={m.full}>
                        {m.name}
                        {m.provider && (
                          <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                            {m.provider}
                          </span>
                        )}
                      </span>
                      <span className="tnum shrink-0 text-[12px] text-muted-foreground">
                        {fmtNum(m.tokens)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
                        <div
                          className={cn(
                            "h-full rounded-full transition-[width] duration-500",
                            m.hit > 40 ? "bg-success" : "bg-primary",
                          )}
                          style={{ width: `${(m.tokens / maxModelTokens) * 100}%` }}
                        />
                      </div>
                      <span className="tnum w-16 shrink-0 text-right text-[11px] text-muted-foreground">
                        {m.requests} 次
                      </span>
                      <span className={cn(
                        "tnum w-11 shrink-0 text-right text-[11px]",
                        m.hit > 40 ? "text-success" : "text-muted-foreground",
                      )}>
                        {m.hit.toFixed(0)}%
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
              条形长度为 Token 占比，绿色表示缓存命中率高于 40%；右侧为请求数与命中率
            </p>
          </CardBody>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>缓存构成</CardTitle></CardHeader>
          <CardBody className="space-y-4">
            {totalCacheRead + totalCacheWrite > 0 ? (
              <>
                <div>
                  <div className="mb-2 flex h-2 overflow-hidden rounded-full bg-secondary">
                    <div className="bg-success transition-[width] duration-700"
                      style={{ width: `${(totalCacheRead / (totalCacheRead + totalCacheWrite)) * 100}%` }} />
                    <div className="bg-warning transition-[width] duration-700"
                      style={{ width: `${(totalCacheWrite / (totalCacheRead + totalCacheWrite)) * 100}%` }} />
                  </div>
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="flex items-center gap-1 text-success">
                      <ArrowDown className="size-3" /> 读取 {fmtNum(totalCacheRead)}
                    </span>
                    <span className="flex items-center gap-1 text-warning">
                      写入 {fmtNum(totalCacheWrite)} <ArrowUp className="size-3" />
                    </span>
                  </div>
                </div>
                {/*
                  Reads bill at 0.1x and writes at 1.25-2x, so the split is the
                  actual cost story. Spelling that out beats two bare counts.
                */}
                <p className="rounded-lg bg-muted/50 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
                  缓存读取按基础价 <span className="text-success">0.1×</span> 计费，
                  写入为 <span className="text-warning">1.25–2×</span>。
                  绿色占比越高说明缓存复用得越好。
                </p>
              </>
            ) : (
              <Empty>暂无缓存活动</Empty>
            )}

            {!!claude && (
              <div className="space-y-1.5 border-t pt-3 text-[12px]">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Claude 请求</span>
                  <span className="tnum">{fmtNum(claude.requests)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Claude 输入 Token</span>
                  <span className="tnum">{fmtNum(claude.promptTokens)}</span>
                </div>
                {!!r?.cache_summary?.non_claude?.requests && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">非 Claude 请求</span>
                    <span className="tnum">{fmtNum(r.cache_summary.non_claude.requests)}</span>
                  </div>
                )}
              </div>
            )}
          </CardBody>
        </Card>
      </div>

      <Card className="overflow-hidden">
        <CardHeader className="border-b">
          <CardTitle>
            Key 用量分布
            <span className="ml-1.5 font-normal text-muted-foreground">{keys.length}</span>
          </CardTitle>
          <div className="flex items-center gap-2">
            {usage.loading && <Spinner />}
            <div className="relative w-48">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                className="h-7 w-full rounded-md border bg-transparent pl-8 pr-7 text-[12px] outline-none focus:border-primary/50"
                placeholder="筛选 key…"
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
          </div>
        </CardHeader>
        <CardBody className="p-0">
          {!keys.length ? (
            <Empty>
              {query ? "没有匹配的 key" : "暂无用量记录。产生请求后，每个 key 的消耗会显示在这里。"}
            </Empty>
          ) : (
            <div className="max-h-[540px] overflow-auto">
              <table className="w-full">
                <thead className="sticky top-0 z-10 border-b bg-muted/95 backdrop-blur">
                  <tr>
                    <Th>Key</Th>
                    <Th className="text-right" sort="requests" active={sort === "requests"} dir={dir} onSort={onSort}>请求</Th>
                    <Th className="text-right" sort="total_tokens" active={sort === "total_tokens"} dir={dir} onSort={onSort}>Token</Th>
                    <Th className="text-right" sort="hit" active={sort === "hit"} dir={dir} onSort={onSort}>命中</Th>
                    <Th className="text-right" sort="credits_left" active={sort === "credits_left"} dir={dir} onSort={onSort}>剩余积分</Th>
                    <Th className="text-right" sort="cost_usd" active={sort === "cost_usd"} dir={dir} onSort={onSort}>花费</Th>
                    <Th className="w-36">占比</Th>
                    <Th>更新</Th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => {
                    const hit = hitRate(k);
                    return (
                      <tr key={k.masked_key}
                        className="border-b text-[13px] transition-colors last:border-0 hover:bg-muted/40">
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px]">
                          {k.masked_key}
                          {k.account_id == null && (
                            <StatusBadge tone="warn" className="ml-1.5">未关联</StatusBadge>
                          )}
                        </td>
                        <td className="tnum px-4 py-2.5 text-right">{fmtNum(k.requests)}</td>
                        <td className="tnum px-4 py-2.5 text-right">{fmtNum(k.total_tokens)}</td>
                        <td className={cn("tnum px-4 py-2.5 text-right",
                          hit > 40 ? "text-success" : "text-muted-foreground")}>
                          {hit.toFixed(0)}%
                        </td>
                        <td className={cn("tnum px-4 py-2.5 text-right",
                          k.credits_left <= 0 ? "text-destructive"
                            : k.credits_left < 150 ? "text-warning" : "")}>
                          {fmtNum(k.credits_left)}
                        </td>
                        <td className="tnum px-4 py-2.5 text-right">{fmtUsd(k.cost_usd)}</td>
                        <td className="px-4 py-2.5">
                          <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                            <div className="h-full rounded-full bg-primary transition-[width] duration-500"
                              style={{ width: `${(k.total_tokens / maxTokens) * 100}%` }} />
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-[12px] text-muted-foreground">
                          {relTime(k.updated_at)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

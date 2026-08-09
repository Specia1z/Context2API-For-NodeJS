import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { CatalogModel, CatalogPricing } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import { Card, CardBody, StatusBadge, Empty, Spinner } from "@/components/shared";
import { BrandIcon } from "@/components/BrandIcon";
import { cn } from "@/lib/utils";
import { Search, X, Copy, Check, Layers } from "lucide-react";

/** Model-type filter chips, ordered by how many models each covers. */
const TYPES = [
  { id: "all", label: "全部" },
  { id: "language", label: "语言" },
  { id: "image", label: "图像" },
  { id: "video", label: "视频" },
  { id: "embedding", label: "嵌入" },
  { id: "speech", label: "语音" },
  { id: "transcription", label: "转录" },
  { id: "reranking", label: "重排序" },
] as const;

/** Tag → short Chinese label. Untranslated tags fall through unchanged. */
const TAG_LABEL: Record<string, string> = {
  "tool-use": "工具调用",
  reasoning: "推理",
  vision: "视觉",
  "implicit-caching": "隐式缓存",
  "explicit-caching": "显式缓存",
  "file-input": "文件输入",
  "web-search": "联网搜索",
  "image-generation": "图像生成",
  "video-generation": "视频生成",
  "websocket-realtime": "实时",
  "websocket-transcription": "实时转录",
  fast: "快速",
  free: "免费",
};

/** Per-token prices are tiny decimals; per-million is how they are quoted. */
function perMillion(v?: string) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return null;
  const m = n * 1_000_000;
  // Precision scales with magnitude. A fixed 2-3 decimals would print the
  // cheapest entries in the catalog (down to $0.0001/M) as "$0.000" — i.e.
  // free, which they are not.
  if (m < 0.01) return `$${m.toFixed(4)}`;
  if (m < 1) return `$${m.toFixed(3)}`;
  return `$${m.toFixed(2)}`;
}

/**
 * The token-price rows worth showing for a language-style model.
 *
 * Cache WRITE was missing entirely from the first version: 44 models publish
 * `input_cache_write` and none of it reached the card, even though it is the
 * expensive half of caching (1.25-2x base input, versus 0.1x to read). Showing
 * only the read price makes caching look strictly cheaper than it is.
 */
function tokenRows(p: CatalogPricing): Array<{ label: string; value: string; tone?: string }> {
  const rows: Array<{ label: string; value: string; tone?: string }> = [];
  const inp = perMillion(p.input);
  const out = perMillion(p.output);
  const cr = perMillion(p.input_cache_read);
  const cw = perMillion(p.input_cache_write);
  if (inp) rows.push({ label: "输入", value: inp });
  if (out) rows.push({ label: "输出", value: out });
  if (cr) rows.push({ label: "缓存读", value: cr, tone: "text-success" });
  if (cw) rows.push({ label: "缓存写", value: cw, tone: "text-warning" });
  return rows;
}

/**
 * Reduce a pricing object to the one or two figures worth showing on a card.
 *
 * Written against the shapes actually present upstream rather than assumed
 * ones: image models price per image, video per second by resolution, speech
 * per character, transcription per second — and for all of those `input` and
 * `output` are literally "0". Reading only input/output would label a third of
 * the catalog as free.
 */
function priceSummary(
  p: CatalogPricing,
  type: string,
  tags?: string[],
): { main: string; sub?: string } {
  if (p.image && Number(p.image) > 0) {
    return { main: `$${Number(p.image).toFixed(3)}`, sub: "每张图" };
  }
  if (p.video_duration_pricing?.length) {
    const costs = p.video_duration_pricing.map((v) => Number(v.cost_per_second)).filter(Number.isFinite);
    const lo = Math.min(...costs);
    const hi = Math.max(...costs);
    return {
      main: lo === hi ? `$${lo}` : `$${lo}–${hi}`,
      sub: `每秒 · ${p.video_duration_pricing.map((v) => v.resolution).join("/")}`,
    };
  }
  if (p.video_token_pricing?.tiers?.length) return { main: "分档计费", sub: "按分辨率" };
  if (p.speech_input_character_cost) {
    const m = perMillion(p.speech_input_character_cost);
    return { main: m ?? "—", sub: "每百万字符" };
  }
  if (p.transcription_duration_cost_per_second) {
    return { main: `$${Number(p.transcription_duration_cost_per_second)}`, sub: "每秒" };
  }

  const inp = perMillion(p.input);
  const out = perMillion(p.output);
  if (!inp && !out) {
    // 17 models report input/output as "0" with no specialised field either.
    // Exactly one of them carries the `free` tag; the rest are almost certainly
    // priced somewhere we cannot see (bfl images, cohere reranking, perplexity
    // sonar). Printing "免费" for all of them would be a billing claim the data
    // does not support, so only the tagged one gets it.
    return tags?.includes("free")
      ? { main: "免费" }
      : { main: "价格未公布", sub: "上游未提供" };
  }
  // Embedding/reranking models have no meaningful output price.
  if (!out || type === "embedding" || type === "reranking") {
    return { main: inp ?? "—", sub: "每百万 token" };
  }
  return { main: `${inp} / ${out}`, sub: "输入 / 输出 · 每百万 token" };
}

/**
 * One model.
 *
 * Structured as three bands — identity, capability, price — separated by rules,
 * so the eye can compare the same band across a grid of cards. The first
 * version stacked everything with no separation and put the price in a corner,
 * which made a wall of cards impossible to scan.
 *
 * Token prices render as a labelled table rather than a single line: a language
 * model has up to four distinct rates (input, output, cache read, cache write)
 * and collapsing them into "$1.30 / $7.80" hides the two that decide whether
 * caching pays off.
 */
function ModelCard({ m }: { m: CatalogModel }) {
  const [copied, setCopied] = useState(false);
  const brand = m.id.includes("/") ? m.id.split("/")[0] : "other";
  const host = m.specification?.provider;
  const rows = tokenRows(m.pricing);
  const special = priceSummary(m.pricing, m.modelType, m.tags);
  // Non-token pricing (per image / per second / per character) has no rows;
  // those models show the single summary figure instead of a table.
  const useTable = rows.length > 0;

  const copyId = () => {
    navigator.clipboard.writeText(m.id);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="group flex flex-col overflow-hidden rounded-xl border bg-card transition-all hover:border-primary/40 hover:shadow-[var(--shadow-raised)]">
      <div className="flex items-start gap-2.5 p-3 pb-2.5">
        <span className="mt-0.5 shrink-0"><BrandIcon brand={brand} size={22} /></span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold leading-tight" title={m.name}>
            {m.name}
          </div>
          <button
            onClick={copyId}
            title="点击复制模型 ID"
            className="mt-1 flex max-w-full items-center gap-1 rounded text-[10px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <span className="truncate font-mono">{m.id}</span>
            {copied
              ? <Check className="size-2.5 shrink-0 text-success" />
              : <Copy className="size-2.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-60" />}
          </button>
        </div>
      </div>

      {m.description && (
        <p
          className="line-clamp-2 px-3 pb-2.5 text-[11px] leading-relaxed text-muted-foreground"
          title={m.description}
        >
          {m.description}
        </p>
      )}

      {!!m.tags?.length && (
        <div className="flex flex-wrap gap-1 px-3 pb-2.5">
          {m.tags.slice(0, 4).map((t) => (
            <span
              key={t}
              className="rounded-full border border-border/60 px-1.5 py-px text-[10px] text-muted-foreground"
            >
              {TAG_LABEL[t] ?? t}
            </span>
          ))}
          {m.tags.length > 4 && (
            <span className="px-1 text-[10px] text-muted-foreground/60">+{m.tags.length - 4}</span>
          )}
        </div>
      )}

      {/* Price band sits at the bottom of every card at the same offset, so a
          grid lines up regardless of how long the name or description ran. */}
      <div className="mt-auto border-t bg-muted/30 px-3 py-2.5">
        {useTable ? (
          <div className="grid grid-cols-2 gap-x-3 gap-y-1">
            {rows.map((r) => (
              <div key={r.label} className="flex items-baseline justify-between gap-1">
                <span className="text-[10px] text-muted-foreground">{r.label}</span>
                <span className={cn("tnum text-[11px] font-medium", r.tone)}>{r.value}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex items-baseline justify-between gap-2">
            <span
              className={cn(
                "tnum truncate text-[13px] font-semibold",
                special.main === "价格未公布" && "text-[11px] font-normal text-muted-foreground",
              )}
            >
              {special.main}
            </span>
            {special.sub && (
              <span className="shrink-0 text-[10px] text-muted-foreground">{special.sub}</span>
            )}
          </div>
        )}

        <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
          <span className="text-[10px] text-muted-foreground/70">
            {useTable ? "每百万 token" : " "}
          </span>
          {host && (
            <span className="truncate text-[10px] text-muted-foreground/70" title="实际承载方">
              {host}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export default function Models() {
  const { data, loading } = usePoll(api.catalog, 0);
  const [query, setQuery] = useState("");
  const [type, setType] = useState<string>("all");
  const [brand, setBrand] = useState<string>("all");

  const all = data?.data ?? [];

  const byType = useMemo(
    () => (type === "all" ? all : all.filter((m) => m.modelType === type)),
    [all, type],
  );

  /** Brand tabs reflect the current type filter, so counts always add up. */
  const brands = useMemo(() => {
    const c = new Map<string, number>();
    for (const m of byType) {
      const b = m.id.includes("/") ? m.id.split("/")[0] : "other";
      c.set(b, (c.get(b) ?? 0) + 1);
    }
    return [...c.entries()].sort((a, b) => b[1] - a[1]);
  }, [byType]);

  const shown = useMemo(() => {
    let list = byType;
    if (brand !== "all") list = list.filter((m) => m.id.startsWith(brand + "/"));
    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          (m.description ?? "").toLowerCase().includes(q),
      );
    }
    return list;
  }, [byType, brand, query]);

  /** Group into sections so a 316-card wall has structure. */
  const grouped = useMemo(() => {
    const g = new Map<string, CatalogModel[]>();
    for (const m of shown) {
      const b = m.id.includes("/") ? m.id.split("/")[0] : "other";
      (g.get(b) ?? g.set(b, []).get(b)!).push(m);
    }
    return [...g.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [shown]);

  const typeCounts = useMemo(() => {
    const c = new Map<string, number>();
    for (const m of all) c.set(m.modelType, (c.get(m.modelType) ?? 0) + 1);
    return c;
  }, [all]);

  return (
    <div className="space-y-4">
      <Card>
        <CardBody className="space-y-2.5 pt-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex flex-wrap items-center gap-0.5 rounded-lg bg-secondary/50 p-0.5">
              {TYPES.map((t) => {
                const n = t.id === "all" ? all.length : (typeCounts.get(t.id) ?? 0);
                if (!n && t.id !== "all") return null;
                return (
                  <button
                    key={t.id}
                    onClick={() => { setType(t.id); setBrand("all"); }}
                    className={cn(
                      "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] transition-colors",
                      type === t.id
                        ? "bg-card font-medium text-foreground shadow-[var(--shadow-card)]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t.label}
                    <span className="tnum text-[11px] text-muted-foreground">{n}</span>
                  </button>
                );
              })}
            </div>

            <div className="relative ml-auto w-56">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                className="h-8 w-full rounded-md border bg-transparent pl-8 pr-7 text-[13px] outline-none focus:border-primary/50"
                placeholder="搜索模型名称或描述…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button onClick={() => setQuery("")} aria-label="清除搜索"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-1 border-t pt-2.5">
            <button
              onClick={() => setBrand("all")}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] transition-colors",
                brand === "all" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              全部厂商
            </button>
            {brands.map(([b, n]) => (
              <button
                key={b}
                onClick={() => setBrand(brand === b ? "all" : b)}
                className={cn(
                  "flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors",
                  brand === b ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <BrandIcon brand={b} size={11} />
                {b} <span className="opacity-60">{n}</span>
              </button>
            ))}
          </div>
        </CardBody>
      </Card>

      {loading && !all.length ? (
        <Card><CardBody className="flex justify-center py-10"><Spinner /></CardBody></Card>
      ) : !shown.length ? (
        <Card><CardBody><Empty>没有匹配的模型</Empty></CardBody></Card>
      ) : (
        grouped.map(([b, list]) => (
          <div key={b} className="space-y-2">
            <div className="flex items-center gap-2">
              <BrandIcon brand={b} size={16} />
              <h3 className="text-[13px] font-semibold">{b}</h3>
              <StatusBadge tone="default">{list.length}</StatusBadge>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {list.map((m) => <ModelCard key={m.id} m={m} />)}
            </div>
          </div>
        ))
      )}

      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Layers className="size-3" />
        共 {all.length} 个模型，当前显示 {shown.length} 个。价格来自上游目录，按每百万 token 折算。
      </p>
    </div>
  );
}

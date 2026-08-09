import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { CatalogModel, CatalogPricing } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import { Card, CardBody, Empty, Spinner } from "@/components/shared";
import { BrandIcon } from "@/components/BrandIcon";
import { cn } from "@/lib/utils";
import { Search, X, Copy, Check, ArrowDown, ArrowUp, ChevronRight } from "lucide-react";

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
  "tool-use": "工具",
  reasoning: "推理",
  vision: "视觉",
  "implicit-caching": "隐式缓存",
  "explicit-caching": "显式缓存",
  "file-input": "文件",
  "web-search": "联网",
  "image-generation": "生图",
  "video-generation": "生视频",
  "websocket-realtime": "实时",
  "websocket-transcription": "实时转录",
  fast: "快速",
  free: "免费",
};

/**
 * Per-token prices are quoted per million.
 *
 * Precision scales with magnitude: the cheapest entries in the catalog are
 * $0.0001/M, and a fixed 2-3 decimals would print those as "$0.000" — i.e.
 * free, which they are not.
 */
function perMillion(v?: string) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return null;
  const m = n * 1_000_000;
  if (m < 0.01) return `$${m.toFixed(4)}`;
  if (m < 1) return `$${m.toFixed(3)}`;
  return `$${m.toFixed(2)}`;
}

/**
 * Non-token pricing, as a single figure.
 *
 * Image models price per image, video per second by resolution, speech per
 * character, transcription per second — and for all of those `input`/`output`
 * are literally "0". Reading only input/output would label a third of the
 * catalog as free.
 */
function specialPrice(p: CatalogPricing, tags?: string[]): { main: string; unit?: string } | null {
  if (p.image && Number(p.image) > 0) return { main: `$${Number(p.image).toFixed(3)}`, unit: "每张" };
  if (p.video_duration_pricing?.length) {
    const c = p.video_duration_pricing.map((v) => Number(v.cost_per_second)).filter(Number.isFinite);
    const lo = Math.min(...c);
    const hi = Math.max(...c);
    return { main: lo === hi ? `$${lo}` : `$${lo}–${hi}`, unit: "每秒" };
  }
  if (p.video_token_pricing?.tiers?.length) return { main: "分档", unit: "按分辨率" };
  if (p.speech_input_character_cost) {
    return { main: perMillion(p.speech_input_character_cost) ?? "—", unit: "每百万字符" };
  }
  if (p.transcription_duration_cost_per_second) {
    return { main: `$${Number(p.transcription_duration_cost_per_second)}`, unit: "每秒" };
  }
  if (!perMillion(p.input) && !perMillion(p.output)) {
    // 17 models report all-zero pricing with no specialised field. Exactly one
    // carries the `free` tag; calling the rest free would be a billing claim
    // the data does not support.
    return tags?.includes("free") ? { main: "免费" } : { main: "未公布", unit: "上游未提供" };
  }
  return null;
}

/**
 * One model, as a dense row.
 *
 * Cards were tried first and did not work here: names run 1-48 characters and
 * descriptions 1-748, so every card ended a different height and a grid of them
 * read as rubble. Rows put the same field in the same column on every line,
 * which is what makes 316 models comparable at a glance — the actual job of
 * this page.
 *
 * The description is the one field that cannot be columnised, so it moves into
 * an expandable detail area instead of stretching the row.
 */
function ModelRow({ m }: { m: CatalogModel }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const brand = m.id.includes("/") ? m.id.split("/")[0] : "other";
  const host = m.specification?.provider;

  const inp = perMillion(m.pricing.input);
  const out = perMillion(m.pricing.output);
  const cr = perMillion(m.pricing.input_cache_read);
  const cw = perMillion(m.pricing.input_cache_write);
  const special = specialPrice(m.pricing, m.tags);

  const copyId = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(m.id);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="border-b last:border-0">
      <div
        className="group flex w-full items-center gap-3 px-3 py-2 transition-colors hover:bg-muted/40"
      >
        <button
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label={`${open ? "收起" : "展开"} ${m.name} 详情`}
          className="flex shrink-0 items-center"
        >
          <ChevronRight
            className={cn("size-3 text-muted-foreground/50 transition-transform", open && "rotate-90")}
          />
        </button>
        <BrandIcon brand={brand} size={16} />

        {/* Identity. Fixed basis so the price columns line up across rows
            regardless of how long a model name is. */}
        <div
          onClick={() => setOpen(!open)}
          className="min-w-0 flex-1 cursor-pointer sm:basis-[38%] sm:flex-none"
        >
          <div className="truncate text-[13px] font-medium leading-tight" title={m.name}>
            {m.name}
          </div>
          <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
            <span className="truncate font-mono" title={m.id}>{m.id}</span>
            <button
              onClick={copyId}
              title="复制模型 ID"
              aria-label={`复制 ${m.id}`}
              className="shrink-0 opacity-0 transition-opacity hover:text-foreground group-hover:opacity-60 focus:opacity-100"
            >
              {copied ? <Check className="size-2.5 text-success" /> : <Copy className="size-2.5" />}
            </button>
          </div>
        </div>

        {/* Capabilities. Hidden below sm — on a narrow screen the price is what
            matters and the tags would wrap the row into three lines. */}
        <div
          onClick={() => setOpen(!open)}
          className="hidden min-w-0 flex-1 cursor-pointer flex-wrap gap-1 md:flex"
        >
          {(m.tags ?? []).slice(0, 3).map((t) => (
            <span key={t} className="rounded bg-secondary/70 px-1.5 py-px text-[10px] text-muted-foreground">
              {TAG_LABEL[t] ?? t}
            </span>
          ))}
        </div>

        {/* Price. Right-aligned tabular figures so the decimal points stack. */}
        <div onClick={() => setOpen(!open)} className="shrink-0 cursor-pointer text-right">
          {special ? (
            <div>
              <span className={cn("tnum text-[12px] font-semibold",
                special.main === "未公布" && "text-[11px] font-normal text-muted-foreground")}>
                {special.main}
              </span>
              {special.unit && (
                <span className="ml-1 text-[10px] text-muted-foreground">{special.unit}</span>
              )}
            </div>
          ) : (
            <>
              <div className="tnum text-[12px] leading-tight">
                <span className="font-semibold">{inp ?? "—"}</span>
                <span className="mx-1 text-muted-foreground/50">→</span>
                <span className="font-semibold">{out ?? "—"}</span>
              </div>
              <div className="mt-0.5 flex justify-end gap-2 text-[10px]">
                {cr ? (
                  <span className="tnum flex items-center gap-0.5 text-success">
                    <ArrowDown className="size-2.5" />{cr}
                  </span>
                ) : null}
                {cw ? (
                  <span className="tnum flex items-center gap-0.5 text-warning">
                    <ArrowUp className="size-2.5" />{cw}
                  </span>
                ) : null}
                {!cr && !cw && <span className="text-muted-foreground/40">无缓存</span>}
              </div>
            </>
          )}
        </div>
      </div>

      {open && (
        <div className="space-y-2.5 bg-muted/30 px-3 pb-3 pl-[42px] pt-1">
          {m.description && (
            <p className="text-[11px] leading-relaxed text-muted-foreground">{m.description}</p>
          )}
          <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[11px]">
            {inp && <Detail label="输入" value={`${inp} /M`} />}
            {out && <Detail label="输出" value={`${out} /M`} />}
            {cr && <Detail label="缓存读" value={`${cr} /M`} tone="text-success" />}
            {cw && <Detail label="缓存写" value={`${cw} /M`} tone="text-warning" />}
            {host && <Detail label="承载方" value={host} />}
            <Detail label="类型" value={m.modelType} />
          </div>
          {(m.tags?.length ?? 0) > 3 && (
            <div className="flex flex-wrap gap-1">
              {m.tags!.map((t) => (
                <span key={t} className="rounded bg-secondary/70 px-1.5 py-px text-[10px] text-muted-foreground">
                  {TAG_LABEL[t] ?? t}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Detail({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="text-muted-foreground/70">{label}</span>
      <span className={cn("tnum font-medium", tone)}>{value}</span>
    </span>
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

  /** Brand tabs reflect the current type filter, so the counts always add up. */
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
          <Card key={b} className="overflow-hidden">
            <div className="flex items-center gap-2 border-b bg-muted/30 px-3 py-2">
              <BrandIcon brand={b} size={14} />
              <span className="text-[12px] font-semibold">{b}</span>
              <span className="tnum text-[11px] text-muted-foreground">{list.length}</span>
              <span className="ml-auto hidden text-[10px] text-muted-foreground/60 sm:block">
                输入 → 输出 · 每百万 token
              </span>
            </div>
            <div>
              {list.map((m) => <ModelRow key={m.id} m={m} />)}
            </div>
          </Card>
        ))
      )}

      <p className="text-[11px] text-muted-foreground">
        共 {all.length} 个模型，当前显示 {shown.length} 个 · 点击任意行展开详情
      </p>
    </div>
  );
}

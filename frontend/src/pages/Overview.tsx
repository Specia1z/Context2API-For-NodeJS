import type React from "react";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import { Card, CardBody, CardHeader, CardTitle, StatusBadge, Spinner, Empty } from "@/components/shared";
import SpotlightCard from "@/components/bits/SpotlightCard";
import CountUp from "@/components/bits/CountUp";
import { fmtNum, fmtUsd, fmtDuration, cn } from "@/lib/utils";
import {
  Activity, Coins, KeyRound, Zap, TrendingUp, ShieldCheck, ShieldAlert, ArrowDown, ArrowUp,
} from "lucide-react";
import {
  Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";

/**
 * Split a formatted string like "1.2M" or "$0.0042" into its numeric part and
 * the surrounding unit, so the number can animate while the unit stays put.
 *
 * Feeding CountUp the whole string would mean re-parsing "1.2M" every frame;
 * this hands it a real number and leaves the prefix/suffix as static text.
 */
function splitUnit(formatted: string): { prefix: string; value: number; suffix: string } {
  const m = /^([^\d-]*)(-?[\d.]+)(.*)$/.exec(formatted);
  if (!m) return { prefix: "", value: 0, suffix: formatted };
  return { prefix: m[1], value: parseFloat(m[2]), suffix: m[3] };
}

/** A number that tweens between polls, preserving its unit prefix/suffix. */
function AnimatedValue({ formatted, className }: { formatted: string; className?: string }) {
  const { prefix, value, suffix } = splitUnit(formatted);
  const decimals = String(value).includes(".") ? String(value).split(".")[1].length : 0;
  return (
    <CountUp to={value} decimals={decimals} prefix={prefix} suffix={suffix} className={className} />
  );
}

/**
 * Hero metric.
 *
 * These four carry the numbers an operator checks first, so they get more
 * visual weight than anything below: larger type, a tinted icon plate, and a
 * cursor-following spotlight. `delay` staggers the entrance so the row resolves
 * left-to-right instead of popping in as one slab.
 */
function Metric({
  icon: Icon, label, value, sub, tone = "default", delay = 0,
}: {
  icon: any; label: string; value: string; sub?: React.ReactNode;
  tone?: "default" | "success" | "warn" | "danger";
  delay?: number;
}) {
  const tones = {
    default: { text: "text-primary", plate: "bg-primary/10", glow: "var(--primary)" },
    success: { text: "text-success", plate: "bg-success/10", glow: "var(--success)" },
    warn: { text: "text-warning", plate: "bg-warning/10", glow: "var(--warning)" },
    danger: { text: "text-destructive", plate: "bg-destructive/10", glow: "var(--destructive)" },
  }[tone];

  return (
    <div
      className="animate-in fade-in slide-in-from-bottom-2 fill-mode-both"
      // Inline: Tailwind can't generate a class per arbitrary delay value.
      style={{ animationDelay: `${delay}ms`, animationDuration: "420ms" }}
    >
      <SpotlightCard spotlightColor={`color-mix(in oklch, ${tones.glow} 18%, transparent)`}>
        <div className="p-4">
          <div className="flex items-start justify-between gap-2">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {label}
            </span>
            <span className={cn("shrink-0 rounded-md p-1.5", tones.plate, tones.text)}>
              <Icon className="size-4" />
            </span>
          </div>
          <AnimatedValue
            formatted={value}
            className="tnum mt-2.5 block text-[28px] font-semibold leading-none tracking-tight"
          />
          {sub && (
            <div className="mt-2 truncate text-[11px] leading-relaxed text-muted-foreground">
              {sub}
            </div>
          )}
        </div>
      </SpotlightCard>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 py-1">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

/**
 * Cache read/write split as a single bar.
 *
 * Two raw token counts don't answer the question people actually have — "is
 * caching paying off?" — because each number only means something relative to
 * the other. The bar shows that ratio directly: mostly green means reads
 * dominate (billed at 0.1x), mostly amber means the cache keeps being
 * rewritten at a 1.25-2x premium.
 */
function CacheBar({ read, write }: { read: number; write: number }) {
  const total = read + write;
  const readPct = total > 0 ? (read / total) * 100 : 0;
  return (
    <div className="space-y-2">
      <div className="flex h-2 overflow-hidden rounded-full bg-secondary">
        <div className="bg-success transition-[width] duration-700 ease-out" style={{ width: `${readPct}%` }} />
        <div className="bg-warning transition-[width] duration-700 ease-out" style={{ width: `${100 - readPct}%` }} />
      </div>
      <div className="flex items-center justify-between text-[11px]">
        <span className="flex items-center gap-1 text-success">
          <ArrowDown className="size-3" /> 读取 {fmtNum(read)}
        </span>
        <span className="flex items-center gap-1 text-warning">
          写入 {fmtNum(write)} <ArrowUp className="size-3" />
        </span>
      </div>
    </div>
  );
}

/** Shared entrance for the lower cards, continuing the hero row's stagger. */
function Rise({ delay, className, children }: {
  delay: number; className?: string; children: React.ReactNode;
}) {
  return (
    <div
      className={cn("animate-in fade-in slide-in-from-bottom-2 fill-mode-both", className)}
      style={{ animationDelay: `${delay}ms`, animationDuration: "420ms" }}
    >
      {children}
    </div>
  );
}

export default function Overview() {
  // Pool endpoints are absent when POOL_MODE=off. Swallow their 404 so the
  // relay-side metrics still render instead of the whole page erroring out.
  const optional = <T,>(fn: () => Promise<T>) => () =>
    fn().catch((e) => { if (e?.status === 404) return null as T; throw e; });

  const stats = usePoll(optional(api.stats), 5000);
  const health = usePoll(api.relayHealth, 5000);
  const usage = usePoll(optional(() => api.usage(24)), 10_000);
  const relay = usePoll(api.relayUsage, 10_000);

  const s = stats.data;
  const h = health.data;
  const u = usage.data;
  const r = relay.data;

  // Turn the cumulative series into per-sample deltas. The stored counters are
  // lifetime totals, so plotting them directly draws a monotonic ramp that says
  // nothing about WHEN traffic actually happened.
  const chart = (u?.samples ?? []).map((sample, i, arr) => {
    const prev = i > 0 ? arr[i - 1] : null;
    const d = (a: number, b: number) => Math.max(0, a - b);
    return {
      t: new Date(sample.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
      Token: prev ? d(sample.total_tokens, prev.total_tokens) : 0,
      缓存命中: prev ? d(sample.cache_read_tokens, prev.cache_read_tokens) : 0,
    };
  });

  const sentinelHealthy = h?.sentinel?.state !== "exhausted";
  const cacheHit = Number(r?.cache_summary?.claude?.cacheHitRatePct ?? 0);
  const cacheRead = u?.total?.cache_read_tokens ?? 0;
  const cacheWrite = u?.total?.cache_write_tokens ?? 0;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric
          icon={KeyRound}
          label="可用 Key"
          value={fmtNum(h?.keys ?? s?.active)}
          sub={`共 ${fmtNum(s?.total)} 个账号 · ${h?.strategy === "credit-aware" ? "积分感知路由" : "轮询"}`}
          tone={(h?.keys ?? 0) > 0 ? "success" : "danger"}
          delay={0}
        />
        <Metric
          icon={Coins}
          label="剩余积分"
          value={fmtNum(s?.credits)}
          sub={`约 ${fmtUsd((s?.credits ?? 0) / 200)} · 耗尽 ${s?.exhausted ?? 0} 个`}
          tone={(s?.credits ?? 0) > 3000 ? "success" : "warn"}
          delay={60}
        />
        <Metric
          icon={Activity}
          label="总请求"
          value={fmtNum(h?.total_requests)}
          sub={`运行 ${fmtDuration((r?.uptime_seconds ?? 0) * 1000)}`}
          delay={120}
        />
        <Metric
          icon={TrendingUp}
          label="累计花费"
          value={fmtUsd(u?.total?.cost_usd)}
          sub={`${fmtNum(u?.total?.total_tokens)} tokens`}
          delay={180}
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <Rise delay={240} className="lg:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle>24 小时流量</CardTitle>
              <StatusBadge tone="info">每点为区间增量</StatusBadge>
            </CardHeader>
            <CardBody>
              {chart.length < 2 ? (
                <Empty>暂无足够数据（需要至少两个采样点）</Empty>
              ) : (
                <ResponsiveContainer width="100%" height={268}>
                  <AreaChart data={chart} margin={{ top: 4, right: 4, left: -12, bottom: 0 }}>
                    <defs>
                      <linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.45} />
                        <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="g2" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--success)" stopOpacity={0.35} />
                        <stop offset="100%" stopColor="var(--success)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis dataKey="t" stroke="var(--muted-foreground)" fontSize={11}
                      tickLine={false} axisLine={false} minTickGap={40} />
                    <YAxis stroke="var(--muted-foreground)" fontSize={11} tickLine={false}
                      axisLine={false} width={48} tickFormatter={(v) => fmtNum(v)} />
                    <Tooltip
                      cursor={{ stroke: "var(--border)", strokeWidth: 1 }}
                      contentStyle={{
                        background: "var(--popover)",
                        border: "1px solid var(--border)",
                        borderRadius: 10, fontSize: 12,
                        boxShadow: "0 8px 24px rgb(0 0 0 / 0.12)",
                      }}
                    />
                    <Area type="monotone" dataKey="Token" stroke="var(--primary)" fill="url(#g1)"
                      strokeWidth={2} animationDuration={700} />
                    <Area type="monotone" dataKey="缓存命中" stroke="var(--success)" fill="url(#g2)"
                      strokeWidth={2} animationDuration={700} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </CardBody>
          </Card>
        </Rise>

        <div className="space-y-3">
          <Rise delay={300}>
            <Card>
              <CardHeader><CardTitle>系统状态</CardTitle></CardHeader>
              <CardBody className="space-y-1 text-sm">
                <Row label="上游哨兵">
                  {h ? (
                    <StatusBadge tone={sentinelHealthy ? "success" : "danger"}>
                      {sentinelHealthy ? <ShieldCheck className="size-3" /> : <ShieldAlert className="size-3" />}
                      {sentinelHealthy ? "正常" : "额度耗尽"}
                    </StatusBadge>
                  ) : <Spinner />}
                </Row>
                <Row label="模型数量"><span className="tnum">{fmtNum(h?.models)}</span></Row>
                <Row label="账号健康">
                  <span className="flex gap-1">
                    <StatusBadge tone="success">{s?.active ?? 0} 可用</StatusBadge>
                    {!!s?.exhausted && <StatusBadge tone="warn">{s.exhausted} 耗尽</StatusBadge>}
                    {!!s?.disabled && <StatusBadge tone="danger">{s.disabled} 停用</StatusBadge>}
                  </span>
                </Row>
              </CardBody>
            </Card>
          </Rise>

          <Rise delay={360}>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  <Zap className="size-4 text-warning" /> 缓存效率
                </CardTitle>
                <StatusBadge tone={cacheHit > 50 ? "success" : cacheHit > 0 ? "warn" : "default"}>
                  命中 {cacheHit.toFixed(1)}%
                </StatusBadge>
              </CardHeader>
              <CardBody className="space-y-3">
                {cacheRead + cacheWrite > 0 ? (
                  <CacheBar read={cacheRead} write={cacheWrite} />
                ) : (
                  <div className="text-[11px] text-muted-foreground">暂无缓存活动</div>
                )}
                <div className="space-y-1 border-t pt-2.5 text-sm">
                  <Row label="输入 Token"><span className="tnum">{fmtNum(u?.total?.prompt_tokens)}</span></Row>
                  <Row label="输出 Token"><span className="tnum">{fmtNum(u?.total?.completion_tokens)}</span></Row>
                </div>
              </CardBody>
            </Card>
          </Rise>
        </div>
      </div>
    </div>
  );
}

import type React from "react";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import { Card, CardBody, CardHeader, CardTitle, StatusBadge, Spinner, Empty } from "@/components/shared";
import { fmtNum, fmtUsd, fmtDuration, cn } from "@/lib/utils";
import {
  Activity, Coins, KeyRound, Zap, TrendingUp, Database, ShieldCheck, ShieldAlert,
} from "lucide-react";
import {
  Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";

function Metric({
  icon: Icon, label, value, sub, tone = "default",
}: {
  icon: any; label: string; value: string; sub?: string;
  tone?: "default" | "success" | "warn" | "danger";
}) {
  const toneColor = {
    default: "text-primary",
    success: "text-success",
    warn: "text-warning",
    danger: "text-destructive",
  }[tone];
  return (
    <Card className="animate-in">
      <CardBody className="flex items-start gap-3">
        <div className={cn("rounded-lg bg-accent p-2", toneColor)}>
          <Icon className="size-4" />
        </div>
        <div className="min-w-0">
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="tnum mt-0.5 text-xl font-semibold">{value}</div>
          {sub && <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{sub}</div>}
        </div>
      </CardBody>
    </Card>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">{label}</span>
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

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric
          icon={KeyRound}
          label="可用 Key"
          value={fmtNum(h?.keys ?? s?.active)}
          sub={`共 ${fmtNum(s?.total)} 个账号 · ${h?.strategy === "credit-aware" ? "积分感知路由" : "轮询"}`}
          tone={(h?.keys ?? 0) > 0 ? "success" : "danger"}
        />
        <Metric
          icon={Coins}
          label="剩余积分"
          value={fmtNum(s?.credits)}
          sub={`约 ${fmtUsd((s?.credits ?? 0) / 200)} · 耗尽 ${s?.exhausted ?? 0} 个`}
          tone={(s?.credits ?? 0) > 3000 ? "success" : "warn"}
        />
        <Metric
          icon={Activity}
          label="总请求"
          value={fmtNum(h?.total_requests)}
          sub={`运行 ${fmtDuration((r?.uptime_seconds ?? 0) * 1000)}`}
        />
        <Metric
          icon={TrendingUp}
          label="累计花费"
          value={fmtUsd(u?.total?.cost_usd)}
          sub={`${fmtNum(u?.total?.total_tokens)} tokens`}
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>24 小时流量</CardTitle>
            <StatusBadge tone="info">每点为区间增量</StatusBadge>
          </CardHeader>
          <CardBody>
            {chart.length < 2 ? (
              <Empty>暂无足够数据（需要至少两个采样点）</Empty>
            ) : (
              <ResponsiveContainer width="100%" height={240}>
                <AreaChart data={chart}>
                  <defs>
                    <linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.5} />
                      <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="g2" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--success)" stopOpacity={0.4} />
                      <stop offset="100%" stopColor="var(--success)" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="t" stroke="var(--muted-foreground)" fontSize={11} tickLine={false} minTickGap={40} />
                  <YAxis stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false}
                    tickFormatter={(v) => fmtNum(v)} />
                  <Tooltip
                    contentStyle={{
                      background: "var(--accent)",
                      border: "1px solid var(--border)",
                      borderRadius: 8, fontSize: 12,
                    }}
                  />
                  <Area type="monotone" dataKey="Token" stroke="var(--primary)" fill="url(#g1)" strokeWidth={2} />
                  <Area type="monotone" dataKey="缓存命中" stroke="var(--success)" fill="url(#g2)" strokeWidth={2} />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </CardBody>
        </Card>

        <div className="space-y-3">
          <Card>
            <CardHeader><CardTitle>系统状态</CardTitle></CardHeader>
            <CardBody className="space-y-2.5 text-sm">
              <Row label="上游哨兵">
                {h ? (
                  <StatusBadge tone={sentinelHealthy ? "success" : "danger"}>
                    {sentinelHealthy ? <ShieldCheck className="size-3" /> : <ShieldAlert className="size-3" />}
                    {sentinelHealthy ? "正常" : "额度耗尽"}
                  </StatusBadge>
                ) : <Spinner />}
              </Row>
              <Row label="模型数量"><span className="tnum">{fmtNum(h?.models)}</span></Row>
              <Row label="缓存命中率">
                <StatusBadge tone={cacheHit > 50 ? "success" : cacheHit > 0 ? "warn" : "default"}>
                  {cacheHit.toFixed(1)}%
                </StatusBadge>
              </Row>
              <Row label="账号健康">
                <span className="flex gap-1">
                  <StatusBadge tone="success">{s?.active ?? 0} 可用</StatusBadge>
                  {!!s?.exhausted && <StatusBadge tone="warn">{s.exhausted} 耗尽</StatusBadge>}
                  {!!s?.disabled && <StatusBadge tone="danger">{s.disabled} 停用</StatusBadge>}
                </span>
              </Row>
            </CardBody>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>缓存效率</CardTitle>
              <Zap className="size-4 text-warning" />
            </CardHeader>
            <CardBody className="space-y-2 text-sm">
              <Row label="缓存读取"><span className="tnum">{fmtNum(u?.total?.cache_read_tokens)}</span></Row>
              <Row label="缓存写入"><span className="tnum">{fmtNum(u?.total?.cache_write_tokens)}</span></Row>
              <Row label="输入 Token"><span className="tnum">{fmtNum(u?.total?.prompt_tokens)}</span></Row>
              <Row label="输出 Token"><span className="tnum">{fmtNum(u?.total?.completion_tokens)}</span></Row>
            </CardBody>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>存储</CardTitle>
              <Database className="size-4 text-muted-foreground" />
            </CardHeader>
            <CardBody className="space-y-2 text-sm">
              <Row label="用量记录"><span className="tnum">{u?.per_key?.length ?? 0}</span></Row>
              <Row label="采样点"><span className="tnum">{u?.samples?.length ?? 0}</span></Row>
            </CardBody>
          </Card>
        </div>
      </div>
    </div>
  );
}

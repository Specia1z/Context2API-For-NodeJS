import { useEffect, useMemo, useState } from "react";
import { api, type AutofillStatus } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Field, Switch, Empty,
} from "@/components/shared";
import { fmtNum, relTime, cn } from "@/lib/utils";
import {
  Bot, PlayCircle, AlertTriangle, CheckCircle2, Network, Trash2, Activity,
  RotateCcw, Snowflake, Power, Search, X, Clock, Info,
} from "lucide-react";

/** Human-readable explanation for each skip reason the backend can report. */
const SKIP_LABEL: Record<string, { text: string; tone: "success" | "warn" | "danger" | "default" }> = {
  "": { text: "已触发补号", tone: "success" },
  disabled: { text: "未启用", tone: "default" },
  window: { text: "不在允许时段", tone: "warn" },
  backoff: { text: "退避中（连续失败）", tone: "danger" },
  daily_cap: { text: "已达每日上限", tone: "warn" },
  above_water: { text: "积分充足，无需补号", tone: "success" },
  job_running: { text: "已有任务运行中", tone: "warn" },
  error: { text: "检查出错", tone: "danger" },
};

/**
 * A metered value that can legitimately exceed its limit.
 *
 * Both meters here overflow in practice — the pool sits at 42k credits against
 * a 12k target, and registeredToday can pass dailyCap because in-flight jobs
 * finish after the cap is reached. Clamping the bar at 100% silently hid that,
 * so a pool at 354% looked identical to one exactly at target. The bar still
 * clamps (it has nowhere to go) but the overflow is stated explicitly.
 */
function Meter({
  label, value, limit, unit, tone = "primary", hint, overflowTone = "success",
}: {
  label: string; value: number; limit: number; unit?: string;
  tone?: "primary" | "success" | "warn" | "danger";
  hint?: React.ReactNode;
  overflowTone?: "success" | "danger";
}) {
  const pct = limit > 0 ? (value / limit) * 100 : 0;
  const over = pct > 100;
  const bar = { primary: "bg-primary", success: "bg-success", warn: "bg-warning", danger: "bg-destructive" }[tone];

  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] text-muted-foreground">{label}</span>
        <span className="tnum text-[12px]">
          <span className="font-medium text-foreground">{fmtNum(value)}</span>
          <span className="text-muted-foreground"> / {fmtNum(limit)}{unit}</span>
        </span>
      </div>
      <div className="relative mt-1.5 h-2 overflow-hidden rounded-full bg-secondary">
        <div className={cn("h-full rounded-full transition-[width] duration-500", bar)}
          style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <div className="mt-1 flex items-center justify-between">
        <span className={cn(
          "tnum text-[11px]",
          over
            ? overflowTone === "danger" ? "text-destructive" : "text-success"
            : "text-muted-foreground",
        )}>
          {pct.toFixed(0)}%{over && (overflowTone === "danger" ? " · 已超上限" : " · 高于目标")}
        </span>
        {hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
      </div>
    </div>
  );
}

export default function Automation({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const { data: status, refresh } = usePoll(api.autofillStatus, 5000);
  const { data: proxyData, refresh: refreshProxies } = usePoll(api.proxies, 10_000);
  const { busy, run } = useAction((m) => notify("err", m));

  const [form, setForm] = useState<Partial<AutofillStatus>>({});
  const [proxyText, setProxyText] = useState("");
  const [proxyDirty, setProxyDirty] = useState(false);
  const [proxyQuery, setProxyQuery] = useState("");
  const [proxyFilter, setProxyFilter] = useState<"all" | "alive" | "problem" | "dead">("all");

  // Seed the form once from the server, then stop overwriting local edits —
  // a 5s poll would otherwise wipe whatever the user is typing.
  useEffect(() => {
    if (status && Object.keys(form).length === 0) {
      setForm({
        enabled: status.enabled, minCredits: status.minCredits, targetCredits: status.targetCredits,
        dailyCap: status.dailyCap, maxPerRun: status.maxPerRun, window: status.window,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  useEffect(() => {
    if (proxyData && !proxyDirty) {
      setProxyText(proxyData.proxies.map((p) => p.url).join("\n"));
    }
  }, [proxyData, proxyDirty]);

  // `lastSkip` is initialised to NONE (empty string) before the first check
  // ever runs, and NONE maps to a green "已触发补号". Without the lastCheck
  // guard a freshly started pool claims it just topped up — reporting an
  // action that never happened.
  const neverChecked = !status?.lastCheck;
  const skip = SKIP_LABEL[status?.lastSkip ?? "disabled"] ?? SKIP_LABEL.disabled;

  const set = <K extends keyof AutofillStatus,>(k: K, v: AutofillStatus[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  // Low water must stay below high water or the pool oscillates: it tops up to
  // target, immediately reads as below minimum, and registers again forever.
  const waterInvalid =
    (form.minCredits ?? 0) > 0 && (form.targetCredits ?? 0) > 0 &&
    (form.minCredits ?? 0) >= (form.targetCredits ?? 0);

  const proxies = proxyData?.proxies ?? [];
  const proxyStats = useMemo(() => ({
    total: proxies.length,
    alive: proxies.filter((p) => p.state === "alive" && p.enabled && !p.coolingSec).length,
    cooling: proxies.filter((p) => p.coolingSec > 0).length,
    disabled: proxies.filter((p) => !p.enabled).length,
    dead: proxies.filter((p) => p.state === "dead").length,
  }), [proxies]);

  const shownProxies = useMemo(() => {
    let list = proxies;
    if (proxyFilter === "alive") list = list.filter((p) => p.state === "alive" && p.enabled && !p.coolingSec);
    else if (proxyFilter === "problem") list = list.filter((p) => !p.enabled || p.coolingSec > 0);
    else if (proxyFilter === "dead") list = list.filter((p) => p.state === "dead");
    const q = proxyQuery.trim().toLowerCase();
    if (q) list = list.filter((p) => p.url.toLowerCase().includes(q) || (p.exit_ip ?? "").includes(q));
    return list;
  }, [proxies, proxyFilter, proxyQuery]);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5"><Bot className="size-4" /> 自动补号</CardTitle>
            <StatusBadge tone={status?.enabled ? "success" : "default"}>
              {status?.enabled ? "已启用" : "未启用"}
            </StatusBadge>
          </CardHeader>
          <CardBody className="space-y-4">
            <Meter
              label="积分水位"
              value={status?.currentCredits ?? 0}
              limit={status?.targetCredits ?? 0}
              unit=" 积分"
              tone={(status?.currentCredits ?? 0) < (status?.minCredits ?? 0) ? "warn" : "success"}
              hint={<>低水位 {fmtNum(status?.minCredits)}</>}
            />

            <Meter
              label="近 24h 注册"
              value={status?.registeredToday ?? 0}
              limit={status?.dailyCap ?? 0}
              tone={(status?.registeredToday ?? 0) >= (status?.dailyCap ?? 0) ? "danger" : "primary"}
              overflowTone="danger"
              hint="含失败注册"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              {neverChecked ? (
                <StatusBadge tone="default">
                  <Clock className="size-3" /> 尚未执行检查
                </StatusBadge>
              ) : (
                <StatusBadge tone={skip.tone}>
                  {skip.tone === "success"
                    ? <CheckCircle2 className="size-3" />
                    : <AlertTriangle className="size-3" />}
                  {skip.text}
                </StatusBadge>
              )}
              <span className="text-[11px] text-muted-foreground">
                检查于 {relTime(status?.lastCheck)}
              </span>
            </div>

            {(status?.consecutiveFailures ?? 0) > 0 && (
              <div className="flex items-center gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
                <AlertTriangle className="size-3.5 shrink-0" />
                <span>
                  连续失败 {status?.consecutiveFailures} 次
                  {status?.backoffUntil && ` · 退避至 ${relTime(status.backoffUntil)}`}
                </span>
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>补号策略</CardTitle>
            <Switch checked={!!form.enabled} onCheckedChange={(v) => set("enabled", v)} />
          </CardHeader>
          <CardBody className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <Field label="低水位（触发）" hint="低于此值开始补号">
                <Input type="number" value={form.minCredits ?? 0}
                  className={cn(waterInvalid && "border-destructive")}
                  onChange={(e) => set("minCredits", +e.target.value || 0)} />
              </Field>
              <Field label="高水位（目标）" hint="必须大于低水位">
                <Input type="number" value={form.targetCredits ?? 0}
                  className={cn(waterInvalid && "border-destructive")}
                  onChange={(e) => set("targetCredits", +e.target.value || 0)} />
              </Field>
              <Field label="每日上限" hint="0 表示不限">
                <Input type="number" value={form.dailyCap ?? 0}
                  onChange={(e) => set("dailyCap", +e.target.value || 0)} />
              </Field>
              <Field label="单次上限" hint="0 表示不限">
                <Input type="number" value={form.maxPerRun ?? 0}
                  onChange={(e) => set("maxPerRun", +e.target.value || 0)} />
              </Field>
            </div>

            {waterInvalid && (
              <div className="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-[11px] leading-relaxed text-destructive">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>低水位需小于高水位，否则补号到目标后会立刻再次触发，形成无限循环。</span>
              </div>
            )}

            <Field label="允许时段" hint="留空表示全天，如 01:00-07:00（可跨午夜）">
              <Input placeholder="全天" value={form.window ?? ""}
                onChange={(e) => set("window", e.target.value)} />
            </Field>

            <div className="flex gap-2">
              <Button variant="primary" className="flex-1" loading={busy} disabled={waterInvalid}
                onClick={() => run(async () => {
                  await api.saveAutofill(form);
                  notify("ok", "配置已保存");
                  refresh();
                })}>
                保存配置
              </Button>
              <Button loading={busy} onClick={() => run(async () => {
                const r = await api.autofillCheck();
                notify("ok", r.started ? "已触发补号任务" : `未触发：${SKIP_LABEL[r.skip]?.text ?? r.skip}`);
                refresh();
              })}>
                <PlayCircle className="size-3.5" /> 立即检查
              </Button>
            </div>

            <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
              <Info className="mt-0.5 size-3 shrink-0" />
              补号检查在每次积分刷新后执行，确保依据的是最新余额。手动任务运行时会自动让行。
            </p>
          </CardBody>
        </Card>
      </div>

      <Card className="flex flex-col">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5"><Network className="size-4" /> 代理池</CardTitle>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">{proxyData?.describe ?? "—"}</span>
            <Switch checked={!!proxyData?.enabled} onCheckedChange={(v) => run(async () => {
              await api.saveProxies({ enabled: v });
              notify("ok", v ? "已启用代理" : "已切换直连");
              refreshProxies();
            })} />
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          {/*
            A 100-proxy pool rendered as one flat table gives no sense of health.
            These four counts are the first thing to look at, and they double as
            filters into the table below.
          */}
          <div className="grid grid-cols-4 gap-2">
            {([
              { id: "all", label: "总数", n: proxyStats.total, cls: "" },
              { id: "alive", label: "可用", n: proxyStats.alive, cls: "text-success" },
              { id: "problem", label: "冷却/停用", n: proxyStats.cooling + proxyStats.disabled, cls: "text-warning" },
              { id: "dead", label: "失效", n: proxyStats.dead, cls: "text-destructive" },
            ] as const).map((s) => (
              <button
                key={s.id}
                // Clicking the active filter clears it, so a filter can always
                // be undone from the control that set it.
                onClick={() => setProxyFilter((f) => (f === s.id ? "all" : s.id))}
                className={cn(
                  "rounded-lg border px-2.5 py-2 text-left transition-colors hover:border-primary/30",
                  proxyFilter === s.id && s.id !== "all" && "border-primary/40 bg-primary/5",
                )}
              >
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{s.label}</div>
                <div className={cn("tnum mt-0.5 text-lg font-semibold leading-none", s.cls)}>{s.n}</div>
              </button>
            ))}
          </div>

          <Field label="代理列表" hint="每行一个，支持 http/https/socks5">
            <textarea
              className="h-24 w-full rounded-lg border bg-transparent p-2.5 font-mono text-[11px] leading-relaxed outline-none focus:border-primary/50"
              value={proxyText}
              onChange={(e) => { setProxyText(e.target.value); setProxyDirty(true); }}
              placeholder="socks5://127.0.0.1:1080"
            />
          </Field>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="primary" size="sm" loading={busy} disabled={!proxyDirty} onClick={() => run(async () => {
              const urls = proxyText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
              await api.saveProxies({ urls });
              setProxyDirty(false);
              notify("ok", `已保存 ${urls.length} 个代理`);
              refreshProxies();
            })}>
              保存列表
            </Button>
            <Button size="sm" variant="ghost" loading={busy} onClick={() => run(async () => {
              const r = await api.checkProxies();
              notify("ok", `健康检查：${r.alive}/${r.total} 可用`);
              refreshProxies();
            })}>
              <Activity className="size-3.5" /> 健康检查
            </Button>
            <Button size="sm" variant="ghost" loading={busy} onClick={() => run(async () => {
              const r = await api.resetProxyCooldown();
              notify("ok", `已重置 ${r.reset} 个代理的冷却`);
              refreshProxies();
            })}>
              <RotateCcw className="size-3.5" /> 重置冷却
            </Button>
            <Button size="sm" variant="ghost" loading={busy}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => run(async () => {
                const r = await api.pruneProxies();
                notify("ok", `已清理 ${r.removed} 个失效代理`);
                refreshProxies();
              })}>
              <Trash2 className="size-3.5" /> 清理失效
            </Button>

            <div className="relative ml-auto w-40">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                className="h-7 w-full rounded-md border bg-transparent pl-8 pr-7 text-[12px] outline-none focus:border-primary/50"
                placeholder="筛选地址/IP…"
                value={proxyQuery}
                onChange={(e) => setProxyQuery(e.target.value)}
              />
              {proxyQuery && (
                <button onClick={() => setProxyQuery("")} aria-label="清除筛选"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                  <X className="size-3" />
                </button>
              )}
            </div>
          </div>

          <div className="max-h-[360px] overflow-auto rounded-lg border">
            {!shownProxies.length ? (
              <Empty>
                {proxies.length ? "没有匹配的代理" : "未配置代理，当前为直连"}
              </Empty>
            ) : (
              <table className="w-full">
                <thead className="sticky top-0 z-10 border-b bg-muted/95 backdrop-blur">
                  <tr className="text-[10px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-3 py-2 text-left font-medium">地址</th>
                    <th className="px-3 py-2 text-left font-medium">出口 IP</th>
                    <th className="px-3 py-2 text-right font-medium">延迟</th>
                    <th className="px-3 py-2 text-right font-medium">成功/失败</th>
                    <th className="px-3 py-2 text-left font-medium">状态</th>
                    <th className="w-0 px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {shownProxies.map((p) => (
                    <tr key={p.id} className="group border-b text-[12px] transition-colors last:border-0 hover:bg-muted/40">
                      <td className="max-w-[150px] truncate px-3 py-2 font-mono text-[11px]" title={p.url}>
                        {p.url}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground">
                        {p.exit_ip || "—"}
                      </td>
                      <td className={cn("tnum px-3 py-2 text-right",
                        !p.latency_ms ? "text-muted-foreground"
                          : p.latency_ms > 3000 ? "text-warning" : "")}>
                        {p.latency_ms ? `${p.latency_ms}ms` : "—"}
                      </td>
                      <td className="tnum px-3 py-2 text-right text-[11px]">
                        <span className="text-success">{p.success_count}</span>
                        <span className="text-muted-foreground">/</span>
                        <span className={p.failure_count ? "text-destructive" : "text-muted-foreground"}>
                          {p.failure_count}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        {!p.enabled ? (
                          <StatusBadge tone="danger">已停用</StatusBadge>
                        ) : p.coolingSec > 0 ? (
                          <StatusBadge tone="warn">
                            <Snowflake className="size-3" />
                            {p.coolingSec}s
                            {p.consecutive_failures > 1 && ` ×${p.consecutive_failures}`}
                          </StatusBadge>
                        ) : (
                          <StatusBadge tone={p.state === "alive" ? "success" : p.state === "dead" ? "danger" : "default"}>
                            {p.state}
                          </StatusBadge>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <div className="flex justify-end opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                          {!p.enabled ? (
                            <Button size="sm" variant="ghost" className="size-6 p-0" title="重新启用"
                              onClick={() => run(async () => {
                                await api.enableProxy(p.id);
                                notify("ok", "已重新启用");
                                refreshProxies();
                              })}>
                              <Power className="size-3.5" />
                            </Button>
                          ) : p.coolingSec > 0 ? (
                            <Button size="sm" variant="ghost" className="size-6 p-0" title="立即重试"
                              onClick={() => run(async () => {
                                await api.resetProxyCooldown(p.id);
                                refreshProxies();
                              })}>
                              <RotateCcw className="size-3.5" />
                            </Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
            <Info className="mt-0.5 size-3 shrink-0" />
            <span>
              失败的代理自动退出轮换并进入冷却，时长按连续失败次数指数增长
              （{proxyData?.cooldownSec ?? 120}s 起，上限 {Math.round((proxyData?.maxCooldownSec ?? 1800) / 60)} 分钟），
              成功一次即清零；连续失败 {proxyData?.maxFailures ?? 5} 次自动停用。
              全部冷却时改用最早恢复的那个，而非退回直连 —— 避免所有注册共用本机 IP。
            </span>
          </p>
        </CardBody>
      </Card>
    </div>
  );
}

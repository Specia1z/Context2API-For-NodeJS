import { useEffect, useState } from "react";
import { api, type AutofillStatus } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Field, Switch, Empty,
} from "@/components/shared";
import { fmtNum, relTime, cn } from "@/lib/utils";
import { Bot, PlayCircle, AlertTriangle, CheckCircle2, Network, Trash2, Activity, RotateCcw, Snowflake, Power } from "lucide-react";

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

export default function Automation({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const { data: status, refresh } = usePoll(api.autofillStatus, 5000);
  const { data: proxyData, refresh: refreshProxies } = usePoll(api.proxies, 10_000);
  const { busy, run } = useAction((m) => notify("err", m));

  const [form, setForm] = useState<Partial<AutofillStatus>>({});
  const [proxyText, setProxyText] = useState("");
  const [proxyDirty, setProxyDirty] = useState(false);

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

  const skip = SKIP_LABEL[status?.lastSkip ?? "disabled"] ?? SKIP_LABEL.disabled;
  const capUsed = status ? Math.min(100, (status.registeredToday / Math.max(1, status.dailyCap)) * 100) : 0;
  const waterPct = status
    ? Math.min(100, (status.currentCredits / Math.max(1, status.targetCredits)) * 100)
    : 0;

  const set = <K extends keyof AutofillStatus,>(k: K, v: AutofillStatus[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5"><Bot className="size-4" /> 自动补号</CardTitle>
          <StatusBadge tone={status?.enabled ? "success" : "default"}>{status?.enabled ? "已启用" : "未启用"}</StatusBadge>
        </CardHeader>
        <CardBody className="space-y-4">
          <div className="rounded-lg border bg-background p-3">
            <div className="mb-2 flex items-center justify-between text-sm">
              <span className="text-muted-foreground">当前水位</span>
              <span className="tnum">
                {fmtNum(status?.currentCredits)} / {fmtNum(status?.targetCredits)} 积分
              </span>
            </div>
            <div className="relative h-2 overflow-hidden rounded-full bg-accent">
              <div className={cn("h-full rounded-full transition-all",
                (status?.currentCredits ?? 0) < (status?.minCredits ?? 0)
                  ? "bg-warning" : "bg-success")}
                style={{ width: `${waterPct}%` }} />
              {/* Low-water marker: shows at a glance how close the pool is to triggering. */}
              <div className="absolute top-0 h-full w-0.5 bg-destructive"
                style={{ left: `${Math.min(100, ((status?.minCredits ?? 0) / Math.max(1, status?.targetCredits ?? 1)) * 100)}%` }}
                title={`低水位线 ${fmtNum(status?.minCredits)}`} />
            </div>
            <div className="mt-2 flex items-center justify-between text-xs">
              <StatusBadge tone={skip.tone}>
                {skip.tone === "success" ? <CheckCircle2 className="size-3" /> : <AlertTriangle className="size-3" />}
                {skip.text}
              </StatusBadge>
              <span className="text-muted-foreground">检查于 {relTime(status?.lastCheck)}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-lg border bg-background p-3">
              <div className="text-xs text-muted-foreground">近 24h 注册</div>
              <div className="tnum mt-0.5 text-lg font-semibold">
                {status?.registeredToday ?? 0}
                <span className="text-sm font-normal text-muted-foreground"> / {status?.dailyCap ?? 0}</span>
              </div>
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-accent">
                <div className={cn("h-full", capUsed > 80 ? "bg-destructive" : "bg-primary")}
                  style={{ width: `${capUsed}%` }} />
              </div>
              <div className="mt-1 text-[10px] text-muted-foreground">含失败注册（同样消耗邮箱与 IP）</div>
            </div>
            <div className="rounded-lg border bg-background p-3">
              <div className="text-xs text-muted-foreground">连续失败</div>
              <div className={cn("tnum mt-0.5 text-lg font-semibold",
                (status?.consecutiveFailures ?? 0) > 0 && "text-destructive")}>
                {status?.consecutiveFailures ?? 0}
              </div>
              {status?.backoffUntil && (
                <div className="mt-1 text-[10px] text-warning">
                  退避至 {relTime(status.backoffUntil)}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-3 border-t pt-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">启用自动补号</span>
              <Switch checked={!!form.enabled} onCheckedChange={(v) => set("enabled", v)} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="低水位（触发）" hint="低于此值开始补号">
                <Input type="number" value={form.minCredits ?? 0}
                  onChange={(e) => set("minCredits", +e.target.value || 0)} />
              </Field>
              <Field label="高水位（目标）" hint="必须大于低水位，否则反复抖动">
                <Input type="number" value={form.targetCredits ?? 0}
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
            <Field label="允许时段" hint="留空表示全天，如 01:00-07:00（可跨午夜）">
              <Input placeholder="全天" value={form.window ?? ""}
                onChange={(e) => set("window", e.target.value)} />
            </Field>

            <div className="flex gap-2">
              <Button variant="primary" className="flex-1" loading={busy} onClick={() => run(async () => {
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
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              补号检查在每次积分刷新后执行，确保依据的是最新余额。手动任务运行时会自动让行。
            </p>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5"><Network className="size-4" /> 代理池</CardTitle>
          <StatusBadge tone={proxyData?.enabled ? "success" : "default"}>{proxyData?.describe ?? "—"}</StatusBadge>
        </CardHeader>
        <CardBody className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">启用代理轮换</span>
            <Switch checked={!!proxyData?.enabled} onCheckedChange={(v) => run(async () => {
              await api.saveProxies({ enabled: v });
              notify("ok", v ? "已启用代理" : "已切换直连");
              refreshProxies();
            })} />
          </div>

          <Field label="代理列表" hint="每行一个，支持 http/https/socks5，例如 socks5://user:pass@host:1080">
            <textarea
              className="h-32 w-full rounded-lg border bg-background p-3 font-mono text-xs focus:border-[var(--primary)] focus:outline-none"
              value={proxyText}
              onChange={(e) => { setProxyText(e.target.value); setProxyDirty(true); }}
              placeholder="socks5://127.0.0.1:1080"
            />
          </Field>

          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="sm" loading={busy} disabled={!proxyDirty} onClick={() => run(async () => {
              const urls = proxyText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
              await api.saveProxies({ urls });
              setProxyDirty(false);
              notify("ok", `已保存 ${urls.length} 个代理`);
              refreshProxies();
            })}>
              保存列表
            </Button>
            <Button size="sm" loading={busy} onClick={() => run(async () => {
              const r = await api.checkProxies();
              notify("ok", `健康检查：${r.alive}/${r.total} 可用`);
              refreshProxies();
            })}>
              <Activity className="size-3.5" /> 健康检查
            </Button>
            <Button size="sm" loading={busy} onClick={() => run(async () => {
              const r = await api.resetProxyCooldown();
              notify("ok", `已重置 ${r.reset} 个代理的冷却`);
              refreshProxies();
            })}>
              <RotateCcw className="size-3.5" /> 重置冷却
            </Button>
            <Button size="sm" loading={busy} onClick={() => run(async () => {
              const r = await api.pruneProxies();
              notify("ok", `已清理 ${r.removed} 个失效代理`);
              refreshProxies();
            })}>
              <Trash2 className="size-3.5" /> 清理失效
            </Button>
          </div>

          <div className="max-h-64 overflow-auto rounded-lg border">
            {!proxyData?.proxies?.length ? (
              <Empty>未配置代理，当前为直连</Empty>
            ) : (
              <table className="w-full text-xs">
                <thead className="border-b text-left text-muted-foreground">
                  <tr>
                    <th className="px-3 py-1.5 font-medium">地址</th>
                    <th className="px-3 py-1.5 font-medium">状态</th>
                    <th className="px-3 py-1.5 font-medium">出口 IP</th>
                    <th className="px-3 py-1.5 text-right font-medium">延迟</th>
                    <th className="px-3 py-1.5 text-right font-medium">成功/失败</th>
                    <th className="px-3 py-1.5 font-medium">冷却</th>
                    <th className="px-3 py-1.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {proxyData.proxies.map((p) => (
                    <tr key={p.id} className="border-b last:border-0">
                      <td className="max-w-[160px] truncate px-3 py-1.5 font-mono" title={p.url}>{p.url}</td>
                      <td className="px-3 py-1.5">
                        <StatusBadge tone={p.state === "alive" ? "success" : p.state === "dead" ? "danger" : "default"}>
                          {p.state}
                        </StatusBadge>
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[10px]">{p.exit_ip || "—"}</td>
                      <td className="tnum px-3 py-1.5 text-right">{p.latency_ms ? `${p.latency_ms}ms` : "—"}</td>
                      <td className="tnum px-3 py-1.5 text-right">
                        <span className="text-success">{p.success_count}</span>
                        {" / "}
                        <span className="text-destructive">{p.failure_count}</span>
                      </td>
                      <td className="px-3 py-1.5">
                        {!p.enabled ? (
                          <StatusBadge tone="danger">已停用</StatusBadge>
                        ) : p.coolingSec > 0 ? (
                          <StatusBadge tone="warn">
                            <Snowflake className="size-3" />
                            {p.coolingSec}s
                            {p.consecutive_failures > 1 && ` ×${p.consecutive_failures}`}
                          </StatusBadge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {!p.enabled ? (
                          <Button size="sm" variant="ghost" title="重新启用"
                            onClick={() => run(async () => {
                              await api.enableProxy(p.id);
                              notify("ok", "已重新启用");
                              refreshProxies();
                            })}>
                            <Power className="size-3.5" />
                          </Button>
                        ) : p.coolingSec > 0 ? (
                          <Button size="sm" variant="ghost" title="立即重试"
                            onClick={() => run(async () => {
                              await api.resetProxyCooldown(p.id);
                              refreshProxies();
                            })}>
                            <RotateCcw className="size-3.5" />
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            失败的代理自动退出轮换并进入冷却，冷却时长按连续失败次数指数增长
            （{proxyData?.cooldownSec ?? 120}s 起，上限 {Math.round((proxyData?.maxCooldownSec ?? 1800) / 60)} 分钟），
            成功一次即清零。连续失败 {proxyData?.maxFailures ?? 5} 次会自动停用。
            全部代理冷却时会改用最早恢复的那个，而非退回直连 —— 避免所有注册共用本机 IP。
          </p>
        </CardBody>
      </Card>
    </div>
  );
}

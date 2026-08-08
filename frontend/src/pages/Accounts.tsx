import { useMemo, useState } from "react";
import { api, type Account } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Empty, Spinner, statusTone, Modal,
} from "@/components/shared";
import { fmtNum, relTime, cn } from "@/lib/utils";
import { RefreshCw, Trash2, Search, RotateCcw, Copy, Check, Download, X } from "lucide-react";

const PAGE_SIZE = 25;

/** Filter tabs, ordered the way an operator scans: healthy → degraded → dead. */
const STATUSES = [
  { id: "all", label: "全部" },
  { id: "active", label: "可用" },
  { id: "exhausted", label: "耗尽" },
  { id: "disabled", label: "停用" },
  { id: "failed", label: "失败" },
  { id: "pending", label: "进行中" },
] as const;

/**
 * Credits as a bar, not a bare number.
 *
 * The relay stops giving new sessions to a key below LOW_CREDITS_DRAIN (150)
 * and treats it as unusable below MIN_USABLE_CREDITS (5). Those thresholds are
 * what decide whether an account still does useful work — but a column of raw
 * numbers makes the reader run that comparison in their head on every row. The
 * bar encodes it: red is effectively dead, amber only serves drain traffic,
 * green still takes new sessions.
 */
function CreditCell({ credits }: { credits: number }) {
  const FULL = 600; // a freshly registered account
  const pct = Math.max(0, Math.min(100, (credits / FULL) * 100));
  const bar =
    credits < 5 ? "bg-destructive" : credits < 150 ? "bg-warning" : "bg-success";
  const text =
    credits < 5 ? "text-destructive" : credits < 150 ? "text-warning" : "text-foreground";

  return (
    <div className="flex items-center justify-end gap-2">
      <div className="h-1 w-10 overflow-hidden rounded-full bg-secondary" aria-hidden>
        <div className={cn("h-full rounded-full transition-[width]", bar)} style={{ width: `${pct}%` }} />
      </div>
      <span className={cn("tnum w-10 text-right text-[13px]", text)}>{fmtNum(credits)}</span>
    </div>
  );
}

/** Column header — one place for the shared type treatment. */
function Th({ className, children }: { className?: string; children?: React.ReactNode }) {
  return (
    <th className={cn(
      "px-4 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-muted-foreground",
      className,
    )}>
      {children}
    </th>
  );
}

export default function Accounts({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const [status, setStatus] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [confirm, setConfirm] = useState<null | { kind: "one"; acct: Account } | { kind: "bulk"; status: string }>(null);
  const [copied, setCopied] = useState(false);

  const { data, refresh, loading } = usePoll(
    () => api.accounts(status === "all" ? undefined : status),
    10_000,
    [status],
  );
  const { busy, run } = useAction((m) => notify("err", m));

  const filtered = useMemo(() => {
    const list = data?.accounts ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (a) => a.email.toLowerCase().includes(q) || a.ctx_key.toLowerCase().includes(q),
    );
  }, [data, query]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const rows = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const a of data?.accounts ?? []) c[a.status] = (c[a.status] ?? 0) + 1;
    return c;
  }, [data]);

  const copyKeys = async () => {
    const keys = filtered.filter((a) => a.ctx_key).map((a) => a.ctx_key).join(",");
    await navigator.clipboard.writeText(keys);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
    notify("ok", `已复制 ${filtered.filter((a) => a.ctx_key).length} 个 key`);
  };

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(filtered, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `accounts-${status}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const destructive = ["failed", "disabled", "exhausted"].includes(status);

  return (
    <div className="space-y-4">
      {/*
        The toolbar used to be one flat row of eight equal-weight buttons, so
        "复制 Key" looked exactly as important as "清空此状态". It is now two
        groups — navigation (which subset am I looking at) on the left, actions
        (what do I do to it) on the right — split by a divider.
      */}
      <Card>
        <CardBody className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-4">
          <div className="flex flex-wrap items-center gap-0.5 rounded-lg bg-secondary/50 p-0.5">
            {STATUSES.map((s) => {
              const active = status === s.id;
              const n = s.id === "all" ? (data?.accounts?.length ?? 0) : (counts[s.id] ?? 0);
              return (
                <button
                  key={s.id}
                  onClick={() => { setStatus(s.id); setPage(0); }}
                  className={cn(
                    "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] transition-colors",
                    active
                      ? "bg-card font-medium text-foreground shadow-[var(--shadow-card)]"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {s.label}
                  {!!n && <span className="tnum text-[11px] text-muted-foreground">{n}</span>}
                </button>
              );
            })}
          </div>

          <div className="relative ml-auto w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 pl-8 pr-8 text-[13px]"
              placeholder="搜索邮箱或 key…"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setPage(0); }}
            />
            {query && (
              <button
                onClick={() => { setQuery(""); setPage(0); }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="清除搜索"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <div className="h-5 w-px bg-border" aria-hidden />

          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={copyKeys} disabled={!filtered.length}
              title="复制当前筛选结果的所有 key">
              {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              复制 Key
            </Button>
            <Button size="sm" variant="ghost" onClick={exportJson} disabled={!filtered.length} title="导出为 JSON">
              <Download className="size-3.5" /> 导出
            </Button>
            <Button size="sm" loading={busy} onClick={() => run(async () => {
              const r = await api.refreshAll();
              notify("ok", `刷新完成：可用 ${r.active} · 耗尽 ${r.exhausted} · 停用 ${r.disabled} · 未知 ${r.transient}`);
              refresh();
            })}>
              <RefreshCw className="size-3.5" /> 刷新积分
            </Button>
            <Button size="sm" variant="ghost" loading={busy} onClick={() => run(async () => {
              const r = await api.restoreFunded();
              notify("ok", `恢复 ${r.restored} 个误判账号`);
              refresh();
            })} title="把被误判为停用、但仍有积分的账号恢复为可用">
              <RotateCcw className="size-3.5" /> 恢复误判
            </Button>
            {destructive && (
              <Button size="sm" variant="ghost"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setConfirm({ kind: "bulk", status })}>
                <Trash2 className="size-3.5" /> 清空此状态
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="border-b">
          <CardTitle>
            账号列表
            <span className="ml-1.5 font-normal text-muted-foreground">{filtered.length}</span>
          </CardTitle>
          {loading && <Spinner />}
        </CardHeader>
        <CardBody className="p-0">
          {!rows.length ? (
            <Empty>{query ? "没有匹配的账号" : "暂无账号"}</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="border-b bg-muted/30">
                  <tr>
                    <Th>邮箱</Th>
                    <Th>状态</Th>
                    <Th className="text-right">积分</Th>
                    <Th>Key</Th>
                    <Th>最近使用</Th>
                    <Th>创建</Th>
                    <Th className="w-0" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => (
                    <tr
                      key={a.id}
                      className="group border-b text-[13px] transition-colors last:border-0 hover:bg-muted/40"
                    >
                      <td className="max-w-[240px] truncate px-4 py-2.5 font-medium" title={a.email}>
                        {a.email}
                      </td>
                      <td className="px-4 py-2.5">
                        <StatusBadge tone={statusTone(a.status)}>{a.status}</StatusBadge>
                        {a.error && (
                          <div className="mt-1 max-w-[220px] truncate text-[11px] text-destructive" title={a.error}>
                            {a.error}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5"><CreditCell credits={a.credits} /></td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-muted-foreground">
                        {a.ctx_key ? `${a.ctx_key.slice(0, 10)}…${a.ctx_key.slice(-4)}` : "—"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-[12px] text-muted-foreground">
                        {relTime(a.last_used_at)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-[12px] text-muted-foreground">
                        {relTime(a.created_at)}
                      </td>
                      <td className="px-3 py-2.5">
                        {/*
                          Row actions stay hidden until the row is hovered or
                          something inside it takes focus. With 25 rows on
                          screen, 50 always-visible icon buttons compete with
                          the data itself; focus-within keeps them reachable by
                          keyboard.
                        */}
                        <div className="flex justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                          <Button size="sm" variant="ghost" className="size-7 p-0" title="刷新此账号积分"
                            onClick={() => run(async () => {
                              const r = await api.refreshCredits(a.id);
                              notify("ok", `${a.email}: ${r.credits} 积分（${r.outcome}）`);
                              refresh();
                            })}>
                            <RefreshCw className="size-3.5" />
                          </Button>
                          <Button size="sm" variant="ghost"
                            className="size-7 p-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                            title="删除"
                            onClick={() => setConfirm({ kind: "one", acct: a })}>
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {pages > 1 && (
            <div className="flex items-center justify-between border-t px-4 py-2.5">
              <span className="text-[12px] text-muted-foreground">
                第 <span className="tnum text-foreground">{safePage + 1}</span> / {pages} 页
                <span className="ml-2 text-muted-foreground/70">共 {filtered.length} 条</span>
              </span>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" disabled={safePage === 0}
                  onClick={() => setPage(safePage - 1)}>上一页</Button>
                <Button size="sm" variant="ghost" disabled={safePage >= pages - 1}
                  onClick={() => setPage(safePage + 1)}>下一页</Button>
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      <Modal open={!!confirm} onClose={() => setConfirm(null)} title="确认删除">
        <p className="text-sm leading-relaxed">
          {confirm?.kind === "one"
            ? <>确定删除账号 <span className="font-medium">{confirm.acct.email}</span>？此操作不可撤销。</>
            : <>确定删除所有状态为「<span className="font-medium">{confirm && "status" in confirm ? confirm.status : ""}</span>」的账号？此操作不可撤销。</>}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>取消</Button>
          <Button size="sm" variant="danger" loading={busy} onClick={() => run(async () => {
            if (confirm?.kind === "one") {
              await api.deleteAccount(confirm.acct.id);
              notify("ok", "已删除");
            } else if (confirm) {
              const r = await api.deleteByStatus(confirm.status);
              notify("ok", `已删除 ${r.deleted} 个账号`);
            }
            setConfirm(null);
            refresh();
          })}>
            删除
          </Button>
        </div>
      </Modal>
    </div>
  );
}

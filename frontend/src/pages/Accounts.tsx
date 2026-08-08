import { useMemo, useState } from "react";
import { api, type Account } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Empty, Spinner, statusTone, Modal,
} from "@/components/shared";
import { fmtNum, relTime, cn } from "@/lib/utils";
import { RefreshCw, Trash2, Search, RotateCcw, Copy, Check, Download } from "lucide-react";

const STATUSES = ["all", "active", "exhausted", "disabled", "failed", "pending"] as const;
const PAGE_SIZE = 25;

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

  return (
    <div className="space-y-3">
      <Card>
        <CardBody className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1">
            {STATUSES.map((s) => (
              <Button
                key={s}
                size="sm"
                variant={status === s ? "primary" : "ghost"}
                onClick={() => { setStatus(s); setPage(0); }}
              >
                {{ all: "全部", active: "可用", exhausted: "耗尽", disabled: "停用", failed: "失败", pending: "进行中" }[s]}
                {s !== "all" && counts[s] ? ` ${counts[s]}` : ""}
              </Button>
            ))}
          </div>

          <div className="relative ml-auto w-56">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input
              className="pl-8"
              placeholder="搜索邮箱或 key…"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setPage(0); }}
            />
          </div>

          <Button size="sm" onClick={copyKeys} disabled={!filtered.length}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} 复制 Key
          </Button>
          <Button size="sm" onClick={exportJson} disabled={!filtered.length}>
            <Download className="size-3.5" /> 导出
          </Button>
          <Button size="sm" loading={busy} onClick={() => run(async () => {
            const r = await api.refreshAll();
            notify("ok", `刷新完成：可用 ${r.active} · 耗尽 ${r.exhausted} · 停用 ${r.disabled} · 未知 ${r.transient}`);
            refresh();
          })}>
            <RefreshCw className="size-3.5" /> 刷新积分
          </Button>
          <Button size="sm" loading={busy} onClick={() => run(async () => {
            const r = await api.restoreFunded();
            notify("ok", `恢复 ${r.restored} 个误判账号`);
            refresh();
          })}>
            <RotateCcw className="size-3.5" /> 恢复误判
          </Button>
          {["failed", "disabled", "exhausted"].includes(status) && (
            <Button size="sm" variant="danger" onClick={() => setConfirm({ kind: "bulk", status })}>
              <Trash2 className="size-3.5" /> 清空此状态
            </Button>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>账号列表（{filtered.length}）</CardTitle>
          {loading && <Spinner />}
        </CardHeader>
        <CardBody className="p-0">
          {!rows.length ? (
            <Empty>没有匹配的账号</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">邮箱</th>
                    <th className="px-4 py-2 font-medium">状态</th>
                    <th className="px-4 py-2 text-right font-medium">积分</th>
                    <th className="px-4 py-2 font-medium">Key</th>
                    <th className="px-4 py-2 font-medium">最近使用</th>
                    <th className="px-4 py-2 font-medium">创建</th>
                    <th className="px-4 py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => (
                    <tr key={a.id} className="border-b transition-colors last:border-0 hover:bg-accent">
                      <td className="max-w-[220px] truncate px-4 py-2" title={a.email}>{a.email}</td>
                      <td className="px-4 py-2">
                        <StatusBadge tone={statusTone(a.status)}>{a.status}</StatusBadge>
                        {a.error && (
                          <div className="mt-0.5 max-w-[200px] truncate text-[11px] text-destructive" title={a.error}>
                            {a.error}
                          </div>
                        )}
                      </td>
                      <td className={cn("tnum px-4 py-2 text-right", a.credits < 5 && "text-warning")}>
                        {fmtNum(a.credits)}
                      </td>
                      <td className="px-4 py-2 font-mono text-[11px] text-muted-foreground">
                        {a.ctx_key ? `${a.ctx_key.slice(0, 12)}…${a.ctx_key.slice(-4)}` : "—"}
                      </td>
                      <td className="px-4 py-2 text-xs text-muted-foreground">{relTime(a.last_used_at)}</td>
                      <td className="px-4 py-2 text-xs text-muted-foreground">{relTime(a.created_at)}</td>
                      <td className="px-4 py-2">
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="ghost" title="刷新此账号积分"
                            onClick={() => run(async () => {
                              const r = await api.refreshCredits(a.id);
                              notify("ok", `${a.email}: ${r.credits} 积分（${r.outcome}）`);
                              refresh();
                            })}>
                            <RefreshCw className="size-3.5" />
                          </Button>
                          <Button size="sm" variant="ghost" title="删除"
                            onClick={() => setConfirm({ kind: "one", acct: a })}>
                            <Trash2 className="size-3.5 text-destructive" />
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
            <div className="flex items-center justify-between border-t px-4 py-2 text-xs">
              <span className="text-muted-foreground">第 {safePage + 1} / {pages} 页</span>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>上一页</Button>
                <Button size="sm" variant="ghost" disabled={safePage >= pages - 1} onClick={() => setPage(safePage + 1)}>下一页</Button>
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      <Modal open={!!confirm} onClose={() => setConfirm(null)} title="确认删除">
        <p className="text-sm">
          {confirm?.kind === "one"
            ? `确定删除账号 ${confirm.acct.email}？此操作不可撤销。`
            : `确定删除所有状态为「${confirm && "status" in confirm ? confirm.status : ""}」的账号？此操作不可撤销。`}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" onClick={() => setConfirm(null)}>取消</Button>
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

import { useMemo } from "react";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/hooks";
import { Card, CardBody, CardHeader, CardTitle, StatusBadge, Empty, Spinner } from "@/components/shared";
import { fmtNum, fmtUsd, relTime, cn } from "@/lib/utils";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export default function Usage() {
  const usage = usePoll(() => api.usage(24), 10_000);
  const relay = usePoll(api.relayUsage, 10_000);
  const u = usage.data;
  const r = relay.data;

  const keys = useMemo(
    () => [...(u?.per_key ?? [])].sort((a, b) => b.total_tokens - a.total_tokens),
    [u],
  );
  const maxTokens = keys[0]?.total_tokens || 1;

  const models = useMemo(() => {
    const entries = Object.entries(r?.per_model ?? {});
    return entries
      .map(([name, v]: [string, any]) => ({
        name: name.split("/").pop() ?? name,
        tokens: v.totalTokens ?? 0,
        requests: v.requests ?? 0,
        hit: Number(v.cacheHitRatePct ?? 0),
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 12);
  }, [r]);

  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>模型用量 Top 12</CardTitle>
            {relay.loading && <Spinner />}
          </CardHeader>
          <CardBody>
            {!models.length ? (
              <Empty>暂无模型用量数据</Empty>
            ) : (
              <ResponsiveContainer width="100%" height={Math.max(220, models.length * 28)}>
                <BarChart data={models} layout="vertical" margin={{ left: 8, right: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
                  <XAxis type="number" stroke="var(--muted-foreground)" fontSize={11}
                    tickFormatter={(v) => fmtNum(v)} tickLine={false} axisLine={false} />
                  <YAxis type="category" dataKey="name" stroke="var(--muted-foreground)" fontSize={11}
                    width={130} tickLine={false} axisLine={false} />
                  <Tooltip
                    cursor={{ fill: "var(--accent)" }}
                    contentStyle={{
                      background: "var(--accent)",
                      border: "1px solid var(--border)",
                      borderRadius: 8, fontSize: 12,
                    }}
                    formatter={(v: any, n: any) => [fmtNum(v as number), n]}
                  />
                  <Bar dataKey="tokens" name="Token" radius={[0, 4, 4, 0]}>
                    {models.map((m, i) => (
                      <Cell key={i} fill={m.hit > 40 ? "var(--success)" : "var(--primary)"} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            )}
            <p className="mt-2 text-[11px] text-muted-foreground">
              绿色表示该模型缓存命中率高于 40%
            </p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader><CardTitle>汇总</CardTitle></CardHeader>
          <CardBody className="grid grid-cols-2 gap-3 text-sm">
            {[
              ["总请求", fmtNum(u?.total?.requests)],
              ["总 Token", fmtNum(u?.total?.total_tokens)],
              ["输入", fmtNum(u?.total?.prompt_tokens)],
              ["输出", fmtNum(u?.total?.completion_tokens)],
              ["缓存读取", fmtNum(u?.total?.cache_read_tokens)],
              ["缓存写入", fmtNum(u?.total?.cache_write_tokens)],
              ["累计花费", fmtUsd(u?.total?.cost_usd)],
              ["池内余额", `${fmtNum(u?.total_balance)} 积分`],
            ].map(([k, v]) => (
              <div key={k} className="rounded-lg border bg-background p-3">
                <div className="text-xs text-muted-foreground">{k}</div>
                <div className="tnum mt-0.5 text-lg font-semibold">{v}</div>
              </div>
            ))}
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Key 用量分布（{keys.length}）</CardTitle>
          {usage.loading && <Spinner />}
        </CardHeader>
        <CardBody className="p-0">
          {!keys.length ? (
            <Empty>暂无用量记录。产生请求后，每个 key 的消耗会显示在这里。</Empty>
          ) : (
            <div className="max-h-[520px] overflow-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 border-b bg-card text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Key</th>
                    <th className="px-4 py-2 text-right font-medium">请求</th>
                    <th className="px-4 py-2 text-right font-medium">Token</th>
                    <th className="px-4 py-2 text-right font-medium">缓存命中</th>
                    <th className="px-4 py-2 text-right font-medium">剩余积分</th>
                    <th className="px-4 py-2 text-right font-medium">花费</th>
                    <th className="w-40 px-4 py-2 font-medium">占比</th>
                    <th className="px-4 py-2 font-medium">更新</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => {
                    const hit = k.prompt_tokens > 0
                      ? (k.cache_read_tokens / k.prompt_tokens) * 100
                      : 0;
                    return (
                      <tr key={k.masked_key}
                        className="border-b transition-colors last:border-0 hover:bg-accent">
                        <td className="px-4 py-2 font-mono text-[11px]">
                          {k.masked_key}
                          {k.account_id == null && (
                            <StatusBadge tone="warn" className="ml-1.5">未关联</StatusBadge>
                          )}
                        </td>
                        <td className="tnum px-4 py-2 text-right">{fmtNum(k.requests)}</td>
                        <td className="tnum px-4 py-2 text-right">{fmtNum(k.total_tokens)}</td>
                        <td className="tnum px-4 py-2 text-right">
                          <span className={cn(hit > 40 && "text-success")}>
                            {hit.toFixed(0)}%
                          </span>
                        </td>
                        <td className={cn("tnum px-4 py-2 text-right",
                          k.credits_left < 150 && k.credits_left > 0 && "text-warning",
                          k.credits_left <= 0 && "text-destructive")}>
                          {fmtNum(k.credits_left)}
                        </td>
                        <td className="tnum px-4 py-2 text-right">{fmtUsd(k.cost_usd)}</td>
                        <td className="px-4 py-2">
                          <div className="h-1.5 overflow-hidden rounded-full bg-accent">
                            <div className="h-full rounded-full bg-primary"
                              style={{ width: `${(k.total_tokens / maxTokens) * 100}%` }} />
                          </div>
                        </td>
                        <td className="px-4 py-2 text-xs text-muted-foreground">{relTime(k.updated_at)}</td>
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

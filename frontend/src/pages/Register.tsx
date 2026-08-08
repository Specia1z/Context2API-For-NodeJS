import { useEffect, useRef, useState } from "react";
import { api, streamJob, type JobState } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import { Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Field, Empty } from "@/components/shared";
import { fmtNum, fmtDuration, cn } from "@/lib/utils";
import { Play, Square, Terminal } from "lucide-react";

type LogLine = { id: number; text: string; tone: "info" | "ok" | "err" };

export default function Register({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const [mode, setMode] = useState<"count" | "target">("count");
  const [count, setCount] = useState(5);
  const [targetUsd, setTargetUsd] = useState(60);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [live, setLive] = useState<JobState | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const unsubRef = useRef<null | (() => void)>(null);
  const seq = useRef(0);

  const { data: job, refresh } = usePoll(api.jobStatus, 3000);
  const { busy, run } = useAction((m) => notify("err", m));
  const state = live ?? job;
  const running = state?.running ?? false;

  const append = (text: string, tone: LogLine["tone"] = "info") =>
    // Bounded: a long target-mode job emits thousands of lines and an unbounded
    // list would grow the DOM until the tab stalls.
    setLogs((l) => [...l.slice(-400), { id: seq.current++, text, tone }]);

  // Follow the tail only when the user is already at the bottom, so scrolling
  // back to read an error is not yanked away by the next log line.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (atBottom) el.scrollTop = el.scrollHeight;
  }, [logs]);

  const attach = () => {
    unsubRef.current?.();
    unsubRef.current = streamJob(
      ({ event, data }) => {
        if (event === "log") append(data?.line ?? "");
        else if (event === "start") append(`▶ 任务开始 (${data?.mode})`, "ok");
        else if (event === "progress") {
          if (data?.status === "success") append(`✅ ${data.label} ${data.email ?? ""}`, "ok");
          else if (data?.status === "failed") append(`❌ ${data.label} ${data.error ?? ""}`, "err");
          setLive((s) => (s ? { ...s, done: (s.done ?? 0) + (data?.status === "running" ? 0 : 1) } : s));
        } else if (event === "done") {
          append("■ 任务结束", "ok");
          setLive(null);
          refresh();
        }
      },
      () => { setLive(null); refresh(); },
    );
  };

  // Re-attach after a reload while a job is still running: the SSE endpoint
  // replays its backlog, so the log view repopulates instead of looking dead.
  useEffect(() => {
    if (job?.running && !unsubRef.current) attach();
    return () => { unsubRef.current?.(); unsubRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.running]);

  const start = () =>
    run(async () => {
      setLogs([]);
      const body = mode === "count" ? { count } : { target_usd: targetUsd };
      const s = await api.register(body);
      setLive(s);
      attach();
      notify("ok", "任务已启动");
    });

  const pct = state && state.total > 0 ? Math.min(100, (state.done / state.total) * 100) : 0;

  return (
    <div className="grid gap-3 lg:grid-cols-3">
      <Card className="lg:col-span-1">
        <CardHeader><CardTitle>批量注册</CardTitle></CardHeader>
        <CardBody className="space-y-3">
          <div className="flex gap-1">
            <Button size="sm" variant={mode === "count" ? "primary" : "ghost"} onClick={() => setMode("count")}>
              按数量
            </Button>
            <Button size="sm" variant={mode === "target" ? "primary" : "ghost"} onClick={() => setMode("target")}>
              按目标额度
            </Button>
          </div>

          {mode === "count" ? (
            <Field label="注册数量" hint="1–100，受并发与每日上限约束">
              <Input type="number" min={1} max={100} value={count}
                onChange={(e) => setCount(Math.max(1, Math.min(100, +e.target.value || 1)))} />
            </Field>
          ) : (
            <Field label="目标额度 (USD)" hint="持续注册直到池内积分达标（1 美元 = 200 积分）">
              <Input type="number" min={1} value={targetUsd}
                onChange={(e) => setTargetUsd(Math.max(1, +e.target.value || 1))} />
            </Field>
          )}

          <div className="flex gap-2">
            <Button variant="primary" className="flex-1" loading={busy} disabled={running} onClick={start}>
              <Play className="size-3.5" /> 开始注册
            </Button>
            {running && (
              <Button variant="danger" onClick={() => run(async () => {
                await api.cancelJob();
                notify("ok", "已请求取消");
              })}>
                <Square className="size-3.5" /> 停止
              </Button>
            )}
          </div>

          {state?.id && (
            <div className="space-y-2 rounded-lg border bg-background p-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">任务 {state.id}</span>
                <StatusBadge tone={running ? "info" : "success"}>{running ? "运行中" : "已结束"}</StatusBadge>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-accent">
                <div
                  className={cn("h-full rounded-full transition-all duration-300",
                    running ? "bg-primary" : "bg-success")}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="tnum flex justify-between text-xs text-muted-foreground">
                <span>{state.done}/{state.total || "?"}</span>
                <span>
                  <span className="text-success">✓{state.succeeded}</span>
                  {" · "}
                  <span className="text-destructive">✗{state.failed}</span>
                </span>
              </div>
              {state.mode === "target" && !!state.targetCredits && (
                <div className="tnum text-xs text-muted-foreground">
                  目标 {fmtNum(state.targetCredits)} 积分 · 当前 {fmtNum(state.currentCredits ?? 0)}
                </div>
              )}
              {state.startedAt && (
                <div className="text-xs text-muted-foreground">
                  用时 {fmtDuration((state.endedAt ?? Date.now()) - state.startedAt)}
                </div>
              )}
            </div>
          )}

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            关闭页面不会中断任务 —— 注册在后台独立运行，重新打开可继续查看进度。
          </p>
        </CardBody>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Terminal className="size-4" /> 实时日志
          </CardTitle>
          <div className="flex items-center gap-2">
            {running && <span className="pulse-live size-2 rounded-full bg-success" />}
            <Button size="sm" variant="ghost" onClick={() => setLogs([])}>清空</Button>
          </div>
        </CardHeader>
        <CardBody className="p-0">
          <div ref={logRef} className="h-[520px] overflow-y-auto p-3 font-mono text-xs leading-relaxed">
            {!logs.length ? (
              <Empty>暂无日志。开始一个任务后，进度会实时显示在这里。</Empty>
            ) : (
              logs.map((l) => (
                <div key={l.id} className={cn("whitespace-pre-wrap break-all",
                  l.tone === "ok" && "text-success",
                  l.tone === "err" && "text-destructive",
                  l.tone === "info" && "text-muted-foreground",
                )}>
                  {l.text}
                </div>
              ))
            )}
          </div>
        </CardBody>
      </Card>
    </div>
  );
}

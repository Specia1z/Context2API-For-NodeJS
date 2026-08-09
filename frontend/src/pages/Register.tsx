import { useEffect, useMemo, useRef, useState } from "react";
import { api, streamJob, type JobState } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import { Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Field } from "@/components/shared";
import { fmtNum, fmtDuration, cn } from "@/lib/utils";
import {
  Play, Square, Terminal, ArrowDownToLine, Eraser, CheckCircle2, XCircle,
  AlertTriangle, Info, Hash, Target,
} from "lucide-react";

type Tone = "info" | "ok" | "err" | "warn";
type LogLine = { id: number; text: string; tone: Tone; at: number };

/**
 * Classify a raw log line into a severity tone.
 *
 * The backend emits plain strings with emoji sentinels rather than structured
 * levels (see src/pool/registrar.mjs) — "… ✅ email (600 积分)", "⛔ 批量注册
 * 中止: …", "⚠ 连续两轮无新增积分". Parsing those markers here is what lets the
 * viewer colour and icon each line; the alternative is a wall of uniform grey
 * text where a failure looks exactly like a progress note.
 *
 * Order matters, and two cases are easy to get wrong — both were caught by
 * running this against the real emitted strings:
 *   · The emoji sentinel is authoritative and is checked FIRST. "⚠ 连续两轮无
 *     新增积分，停止（可能持续失败…）" contains the word 失败 inside a
 *     parenthetical explanation, so a keyword-first rule marks a warning as an
 *     error.
 *   · "完成: 成功 4, 失败 1" is the end-of-run SUMMARY. It always contains 失败
 *     (even when the count is 0), so it must be recognised before the failure
 *     keyword can claim it.
 */
function classify(text: string): Tone {
  // 1. Explicit sentinels the backend controls.
  if (/[❌⛔]/.test(text)) return "err";
  if (/[⚠]/.test(text)) return "warn";
  if (/[✅]/.test(text)) return "ok";
  // 2. The summary line reports failures without being one.
  if (/^完成[:：]/.test(text)) return "ok";
  // 3. Keyword fallback for lines with no sentinel.
  if (/失败|异常|中止/.test(text)) return "err";
  if (/重试|停止/.test(text)) return "warn";
  return "info";
}

const TONE_STYLES: Record<Tone, { text: string; icon: typeof Info; iconColor: string }> = {
  ok: { text: "text-foreground", icon: CheckCircle2, iconColor: "text-success" },
  err: { text: "text-foreground", icon: XCircle, iconColor: "text-destructive" },
  warn: { text: "text-foreground", icon: AlertTriangle, iconColor: "text-warning" },
  info: { text: "text-muted-foreground", icon: Info, iconColor: "text-muted-foreground/50" },
};

/** Strip the emoji sentinel — the icon column already carries that meaning. */
function cleanText(text: string) {
  return text.replace(/^[▶■]\s*/, "").replace(/[✅❌⚠⛔]\s*/g, "").trim();
}

function LogRow({ line, showTime }: { line: LogLine; showTime: boolean }) {
  const s = TONE_STYLES[line.tone];
  const Icon = s.icon;
  return (
    <div className={cn(
      "group flex items-start gap-2 rounded px-2 py-[3px] transition-colors hover:bg-muted/40",
      s.text,
    )}>
      <Icon className={cn("mt-[3px] size-3 shrink-0", s.iconColor)} />
      {showTime && (
        <span className="tnum mt-px shrink-0 text-[10px] tabular-nums text-muted-foreground/60">
          {new Date(line.at).toLocaleTimeString("zh-CN", { hour12: false })}
        </span>
      )}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{cleanText(line.text)}</span>
    </div>
  );
}

export default function Register({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const [mode, setMode] = useState<"count" | "target">("count");
  const [count, setCount] = useState(5);
  const [targetUsd, setTargetUsd] = useState(60);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [live, setLive] = useState<JobState | null>(null);
  const [filter, setFilter] = useState<"all" | "err">("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const logRef = useRef<HTMLDivElement>(null);
  const unsubRef = useRef<null | (() => void)>(null);
  const seq = useRef(0);

  const { data: job, refresh } = usePoll(api.jobStatus, 3000);
  const { busy, run } = useAction((m) => notify("err", m));
  const state = live ?? job;
  const running = state?.running ?? false;

  const append = (text: string, tone?: Tone, at?: number) =>
    // Bounded: a long target-mode job emits thousands of lines and an unbounded
    // list would grow the DOM until the tab stalls.
    setLogs((l) => [
      ...l.slice(-400),
      // `at` comes from the server when available. Falling back to Date.now()
      // for replayed events stamped every line with the reconnect instant.
      { id: seq.current++, text, tone: tone ?? classify(text), at: at ?? Date.now() },
    ]);

  const errorCount = useMemo(() => logs.filter((l) => l.tone === "err").length, [logs]);
  const shown = useMemo(
    () => (filter === "err" ? logs.filter((l) => l.tone === "err") : logs),
    [logs, filter],
  );

  // Follow the tail only while auto-scroll is on, so scrolling back to read an
  // error is not yanked away by the next line.
  useEffect(() => {
    const el = logRef.current;
    if (el && autoScroll) el.scrollTop = el.scrollHeight;
  }, [shown, autoScroll]);

  // Scrolling up turns following off; returning to the bottom turns it back on.
  // Inferring intent from scroll position avoids a mode the user has to manage.
  const onScroll = () => {
    const el = logRef.current;
    if (!el) return;
    setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  };

  const attach = () => {
    unsubRef.current?.();
    unsubRef.current = streamJob(
      ({ event, data }) => {
        const at = data?.__ts;
        if (event === "log") append(data?.line ?? "", undefined, at);
        else if (event === "start") append(`任务开始 (${data?.mode})`, "ok", at);
        else if (event === "progress") {
          if (data?.status === "success") append(`${data.label} ${data.email ?? ""}`, "ok", at);
          else if (data?.status === "failed") append(`${data.label} ${data.error ?? ""}`, "err", at);
          setLive((s) => (s ? { ...s, done: (s.done ?? 0) + (data?.status === "running" ? 0 : 1) } : s));
        } else if (event === "done") {
          append("任务结束", "ok", at);
          setLive(null);
          refresh();
        }
      },
      () => { setLive(null); refresh(); },
    );
  };

  // Re-attach after a reload while a job is still running: the SSE endpoint
  // replays its backlog, so the log view repopulates instead of looking dead.
  //
  // The cleanup deliberately does NOT detach on every `job.running` change.
  // It used to, and that was the source of duplicated log lines: starting a job
  // attached once, then this effect fired, tore the stream down, and attached a
  // second one — which replayed the backlog and re-appended the lines already
  // on screen. Detach only on unmount.
  useEffect(() => {
    if (job?.running && !unsubRef.current) attach();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.running]);

  useEffect(() => () => {
    unsubRef.current?.();
    unsubRef.current = null;
  }, []);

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
  const elapsed = state?.startedAt ? (state.endedAt ?? Date.now()) - state.startedAt : 0;

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-1">
        <Card>
          <CardHeader><CardTitle>批量注册</CardTitle></CardHeader>
          <CardBody className="space-y-4">
            {/*
              Mode was two loose buttons that read as actions. As cards with an
              icon and a one-line rationale, the choice explains itself and the
              selected state is unmistakable.
            */}
            <div className="grid grid-cols-2 gap-2">
              {([
                { id: "count", icon: Hash, label: "按数量", hint: "注册固定个数" },
                { id: "target", icon: Target, label: "按额度", hint: "注册到积分达标" },
              ] as const).map((m) => {
                const active = mode === m.id;
                return (
                  <button
                    key={m.id}
                    onClick={() => setMode(m.id)}
                    disabled={running}
                    className={cn(
                      "rounded-lg border p-2.5 text-left transition-colors disabled:opacity-50",
                      active
                        ? "border-primary/50 bg-primary/5"
                        : "hover:border-primary/30 hover:bg-muted/40",
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      <m.icon className={cn("size-3.5", active ? "text-primary" : "text-muted-foreground")} />
                      <span className={cn("text-[13px]", active && "font-medium")}>{m.label}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">{m.hint}</div>
                  </button>
                );
              })}
            </div>

            {mode === "count" ? (
              <Field label="注册数量" hint="1–100，受并发与每日上限约束">
                <Input type="number" min={1} max={100} value={count} disabled={running}
                  onChange={(e) => setCount(Math.max(1, Math.min(100, +e.target.value || 1)))} />
              </Field>
            ) : (
              <Field label="目标额度 (USD)" hint="持续注册直到池内积分达标（1 美元 = 200 积分）">
                <Input type="number" min={1} value={targetUsd} disabled={running}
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

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              关闭页面不会中断任务 —— 注册在后台独立运行，重新打开可继续查看进度。
            </p>
          </CardBody>
        </Card>

        {state?.id && (
          <Card>
            <CardHeader>
              <CardTitle>任务进度</CardTitle>
              <StatusBadge tone={running ? "info" : "success"}>
                {running && <span className="pulse-live mr-1 inline-block size-1.5 rounded-full bg-current" />}
                {running ? "运行中" : "已结束"}
              </StatusBadge>
            </CardHeader>
            <CardBody className="space-y-3">
              {/* The percentage sits on the bar's own line so the eye reads
                  magnitude and exact value in one place. */}
              <div>
                <div className="mb-1.5 flex items-baseline justify-between">
                  <span className="tnum text-xl font-semibold leading-none">
                    {state.done}
                    <span className="text-sm font-normal text-muted-foreground">
                      /{state.total || "?"}
                    </span>
                  </span>
                  <span className="tnum text-[13px] text-muted-foreground">{pct.toFixed(0)}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                  <div
                    className={cn("h-full rounded-full transition-all duration-500",
                      running ? "bg-primary" : "bg-success")}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg bg-success/10 px-2.5 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-success/80">成功</div>
                  <div className="tnum text-lg font-semibold leading-tight text-success">
                    {state.succeeded}
                  </div>
                </div>
                <div className={cn("rounded-lg px-2.5 py-2",
                  state.failed ? "bg-destructive/10" : "bg-muted/50")}>
                  <div className={cn("text-[10px] uppercase tracking-wider",
                    state.failed ? "text-destructive/80" : "text-muted-foreground")}>失败</div>
                  <div className={cn("tnum text-lg font-semibold leading-tight",
                    state.failed ? "text-destructive" : "text-muted-foreground")}>
                    {state.failed}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5 border-t pt-2.5 text-[12px]">
                {state.mode === "target" && !!state.targetCredits && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">积分进度</span>
                    <span className="tnum">
                      {fmtNum(state.currentCredits ?? 0)}
                      <span className="text-muted-foreground"> / {fmtNum(state.targetCredits)}</span>
                    </span>
                  </div>
                )}
                {!!elapsed && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">用时</span>
                    <span className="tnum">{fmtDuration(elapsed)}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-muted-foreground">任务 ID</span>
                  <span className="font-mono text-[11px] text-muted-foreground">{state.id}</span>
                </div>
              </div>
            </CardBody>
          </Card>
        )}
      </div>

      <Card className="flex flex-col overflow-hidden lg:col-span-2">
        <CardHeader className="border-b">
          <CardTitle className="flex items-center gap-1.5">
            <Terminal className="size-4" /> 实时日志
            {!!logs.length && (
              <span className="tnum font-normal text-muted-foreground">{logs.length}</span>
            )}
          </CardTitle>
          <div className="flex items-center gap-1.5">
            {/* Error filter appears only when there are errors to filter to —
                a permanently disabled control is just noise. */}
            {errorCount > 0 && (
              <button
                onClick={() => setFilter(filter === "err" ? "all" : "err")}
                className={cn(
                  "flex items-center gap-1 rounded-md px-2 py-1 text-[12px] transition-colors",
                  filter === "err"
                    ? "bg-destructive/15 text-destructive"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <XCircle className="size-3" /> {errorCount} 个错误
              </button>
            )}
            {!autoScroll && (
              <Button size="sm" variant="ghost" className="h-7"
                onClick={() => { setAutoScroll(true); const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }}>
                <ArrowDownToLine className="size-3.5" /> 跟随
              </Button>
            )}
            <Button size="sm" variant="ghost" className="h-7" onClick={() => setLogs([])} disabled={!logs.length}>
              <Eraser className="size-3.5" /> 清空
            </Button>
          </div>
        </CardHeader>
        <CardBody className="p-0">
          <div
            ref={logRef}
            onScroll={onScroll}
            className="h-[560px] overflow-y-auto p-2 font-mono text-[12px] leading-relaxed"
          >
            {!shown.length ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <Terminal className="size-7 text-muted-foreground/30" />
                <div className="text-[13px] text-muted-foreground">
                  {filter === "err" ? "没有错误" : "暂无日志"}
                </div>
                {filter !== "err" && (
                  <div className="max-w-[280px] text-[11px] leading-relaxed text-muted-foreground/70">
                    开始一个任务后，注册进度会实时显示在这里
                  </div>
                )}
              </div>
            ) : (
              shown.map((l) => <LogRow key={l.id} line={l} showTime />)
            )}
          </div>
        </CardBody>
      </Card>
    </div>
  );
}

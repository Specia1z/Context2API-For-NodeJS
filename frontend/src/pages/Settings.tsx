import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { CacheSettings } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Field, Switch,
} from "@/components/shared";
import { cn } from "@/lib/utils";
import {
  Mail, CheckCircle2, XCircle, FlaskConical, Save, Info, Database, UserPlus,
  AlertTriangle, RotateCcw, ShieldCheck,
} from "lucide-react";

/** Inline advisory line. Warnings here are load-bearing — several captcha
 *  settings fail at registration time rather than at save time. */
function Note({ tone, children }: { tone: "warn" | "ok"; children: React.ReactNode }) {
  const Icon = tone === "warn" ? AlertTriangle : CheckCircle2;
  return (
    <div className={cn(
      "flex items-start gap-1.5 rounded-md px-2.5 py-2 text-[11px] leading-relaxed",
      tone === "warn"
        ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
        : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    )}>
      <Icon className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

/**
 * Prompt-cache strategies. Wording matters here: the wrong pick costs money
 * silently rather than failing, so each option states when it is right.
 */
const CACHE_MODES = [
  {
    id: "manual" as const,
    name: "手动断点",
    hint: "由中继自己打缓存断点（稳定前缀 + 会话尾部）。号池多 key 部署推荐：缓存按 key 隔离，切 key 必然冷写，自己控制断点成本更可预测、也便于积分归因。",
  },
  {
    id: "auto" as const,
    name: "自动 (auto)",
    hint: "交给上游网关决定断点位置。适合单 key 稳定、会话较长的部署。官方提示：纯一次性流量下反而更贵，因为写入溢价永远赚不回来。",
  },
  {
    id: "off" as const,
    name: "关闭",
    hint: "完全不缓存。只有在流量确实是一次性、没有任何后续读取时才划算。",
  },
];

const TTL_CHOICES = [
  { v: 300, label: "5 分钟", hint: "写入 1.25×" },
  { v: 3600, label: "1 小时", hint: "写入 2×" },
];

const PROVIDERS = [
  {
    id: "temporam",
    name: "temporam.com",
    hint: "公开服务，无需任何凭据，开箱即用。邮件仅保留约 10 分钟。",
    fields: ["domain"] as const,
    zeroConfig: true,
  },
  {
    id: "cfmail",
    name: "cloudflare_temp_email",
    hint: "自建的 cloudflare_temp_email 实例，使用管理员密码鉴权",
    fields: ["baseUrl", "adminAuth", "domain"] as const,
  },
  {
    id: "vmail",
    name: "VMAIL",
    hint: "VMAIL 风格 REST API，使用 X-API-Key 鉴权",
    fields: ["baseUrl", "apiKey", "domain", "expiresIn"] as const,
  },
];

const LABELS: Record<string, { label: string; hint?: string; placeholder?: string }> = {
  baseUrl: { label: "服务地址", placeholder: "https://mail.example.com", hint: "邮箱服务的根地址，不含路径" },
  adminAuth: { label: "管理员密码", placeholder: "留空表示不修改", hint: "cfmail 的 x-admin-auth" },
  apiKey: { label: "API Key", placeholder: "留空表示不修改", hint: "vmail 的 X-API-Key" },
  domain: { label: "邮箱域名", placeholder: "example.com", hint: "临时邮箱使用的域名" },
  expiresIn: { label: "邮箱有效期（秒）", placeholder: "120", hint: "0 表示使用服务端默认值" },
};

/** A labelled on/off row — repeated for every boolean setting. */
function ToggleRow({ title, desc, checked, onChange }: {
  title: string; desc: string; checked: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <div className="min-w-0">
        <div className="text-[13px] font-medium">{title}</div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{desc}</div>
      </div>
      <Switch className="mt-0.5 shrink-0" checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

/** Segmented choice — replaces rows of ghost buttons that read as actions. */
function Segmented<T extends string | number>({ options, value, onChange }: {
  options: Array<{ v: T; label: string; hint?: string }>;
  value: T | undefined;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex gap-0.5 rounded-lg bg-secondary/50 p-0.5">
      {options.map((o) => (
        <button
          key={String(o.v)}
          onClick={() => onChange(o.v)}
          className={cn(
            "flex-1 rounded-md px-2.5 py-1.5 text-[12px] transition-colors",
            value === o.v
              ? "bg-card font-medium text-foreground shadow-[var(--shadow-card)]"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
          {o.hint && (
            <span className="ml-1 text-[10px] text-muted-foreground">{o.hint}</span>
          )}
        </button>
      ))}
    </div>
  );
}

/** Per-section footer: dirty indicator, revert, and a scoped save. */
function SectionActions({ dirty, busy, onSave, onReset, label = "保存" }: {
  dirty: boolean; busy: boolean; onSave: () => void; onReset: () => void; label?: string;
}) {
  return (
    <div className="flex items-center gap-2 border-t pt-3">
      {dirty && (
        <span className="flex items-center gap-1 text-[11px] text-warning">
          <AlertTriangle className="size-3" /> 有未保存的修改
        </span>
      )}
      <div className="ml-auto flex gap-2">
        {dirty && (
          <Button size="sm" variant="ghost" onClick={onReset}>
            <RotateCcw className="size-3.5" /> 撤销
          </Button>
        )}
        <Button size="sm" variant="primary" loading={busy} disabled={!dirty} onClick={onSave}>
          <Save className="size-3.5" /> {label}
        </Button>
      </div>
    </div>
  );
}

export default function Settings({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const { data, refresh } = usePoll(api.settings, 0);
  const { busy, run } = useAction((m) => notify("err", m));

  const [mail, setMail] = useState<Record<string, any>>({});
  const [reg, setReg] = useState<Record<string, any>>({});
  const [cache, setCache] = useState<Partial<CacheSettings>>({});
  // Dirty state is tracked PER SECTION. Previously one shared flag drove three
  // buttons that each submitted the whole payload, so pressing "save" under
  // 缓存策略 also committed half-finished mail credentials the user had not
  // reviewed — and every button lit up the moment any field anywhere changed.
  const [dirty, setDirty] = useState({ mail: false, reg: false, cache: false });
  const [test, setTest] = useState<null | { ok: boolean; address?: string; error?: string; ms: number }>(null);

  const anyDirty = dirty.mail || dirty.reg || dirty.cache;

  // Seed once. This page has no polling for exactly this reason: a refresh
  // mid-edit would silently discard whatever the user was typing.
  useEffect(() => {
    if (data && !anyDirty) {
      setMail({ ...data.mail });
      setReg({ ...data.registrar });
      setCache({ ...data.cache });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, anyDirty]);

  const provider = PROVIDERS.find((p) => p.id === mail.provider) ?? PROVIDERS[0];
  const setM = (k: string, v: any) => { setMail((m) => ({ ...m, [k]: v })); setDirty((d) => ({ ...d, mail: true })); setTest(null); };
  const setR = (k: string, v: any) => { setReg((r) => ({ ...r, [k]: v })); setDirty((d) => ({ ...d, reg: true })); };
  /** Nested setter for the captcha sub-object. */
  const setCap = (k: string, v: any) => {
    setReg((r) => ({ ...r, captcha: { ...(r.captcha ?? {}), [k]: v } }));
    setDirty((d) => ({ ...d, reg: true }));
  };
  const setC = (k: keyof CacheSettings, v: any) => { setCache((c) => ({ ...c, [k]: v })); setDirty((d) => ({ ...d, cache: true })); };

  /** Drop masked placeholders so a blank secret means "keep existing". */
  const mailPayload = () => {
    const m: Record<string, any> = { provider: mail.provider };
    for (const f of provider.fields) {
      const v = mail[f];
      if (v === undefined || v === null) continue;
      if (typeof v === "string" && /^\*+$/.test(v)) continue;
      m[f] = v;
    }
    return m;
  };

  const regPayload = () => {
    const r: Record<string, any> = {
      concurrency: reg.concurrency, keyName: reg.keyName,
      otpTimeoutSec: reg.otpTimeoutSec, skipOtp: reg.skipOtp,
      maxRetries: reg.maxRetries, powEnabled: reg.powEnabled,
    };
    if (typeof reg.accountPassword === "string" && reg.accountPassword && !/^\*+$/.test(reg.accountPassword)) {
      r.accountPassword = reg.accountPassword;
    }
    const c = reg.captcha ?? {};
    const cap: Record<string, any> = {
      mode: c.mode, siteKey: c.siteKey ?? "", timeoutMs: c.timeoutMs,
      headless: c.headless, browserPath: c.browserPath ?? "",
    };
    // Same masked-placeholder rule as the other secrets.
    if (typeof c.apiKey === "string" && c.apiKey && !/^\*+$/.test(c.apiKey)) cap.apiKey = c.apiKey;
    r.captcha = cap;
    return r;
  };

  /** Save one section. The API merges partial patches, so omitting a section
   *  leaves it untouched — which is what makes scoped saves safe. */
  const saveSection = (section: "mail" | "reg" | "cache", okMsg: string) =>
    run(async () => {
      const body =
        section === "mail" ? { mail: mailPayload() }
          : section === "reg" ? { registrar: regPayload() }
            : { cache };
      const r = await api.saveSettings(body);
      setDirty((d) => ({ ...d, [section]: false }));
      if (section === "mail") {
        setTest(null);
        notify("ok", r.status.mailReady ? "已保存，邮箱服务已就绪" : "已保存（邮箱仍未就绪）");
      } else {
        notify("ok", okMsg);
      }
      refresh();
    });

  const resetSection = (section: "mail" | "reg" | "cache") => {
    if (!data) return;
    if (section === "mail") setMail({ ...data.mail });
    else if (section === "reg") setReg({ ...data.registrar });
    else setCache({ ...data.cache });
    setDirty((d) => ({ ...d, [section]: false }));
    setTest(null);
  };

  const status = data?.status;
  const mode = cache.mode ?? "manual";
  const activeMode = useMemo(() => CACHE_MODES.find((m) => m.id === mode), [mode]);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5"><Mail className="size-4" /> 邮箱服务</CardTitle>
            <StatusBadge tone={status?.mailReady ? "success" : "warn"}>
              {status?.mailReady ? <CheckCircle2 className="size-3" /> : <XCircle className="size-3" />}
              {status?.mailReady ? "已就绪" : "未配置"}
            </StatusBadge>
          </CardHeader>
          <CardBody className="space-y-3">
            <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
              <Info className="mt-0.5 size-3 shrink-0" />
              注册新账号需要一次性邮箱接收验证码。未配置时其余功能（中继、积分刷新、
              key 下发）均正常，仅「注册」不可用。
            </p>

            {status?.mailError && !status.mailReady && (
              <div className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-[11px] leading-relaxed text-warning">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>{status.mailError}</span>
              </div>
            )}

            <Field label="服务类型">
              <Segmented
                options={PROVIDERS.map((p) => ({ v: p.id, label: p.name }))}
                value={mail.provider}
                onChange={(v) => setM("provider", v)}
              />
            </Field>
            <p className="-mt-1 text-[11px] leading-relaxed text-muted-foreground">{provider.hint}</p>

            {provider.zeroConfig && (
              <div className="flex items-center gap-1.5 rounded-lg bg-success/10 px-3 py-2 text-[11px] text-success">
                <CheckCircle2 className="size-3.5 shrink-0" />
                该服务无需凭据，直接点「测试连接」即可验证并使用
              </div>
            )}

            {provider.fields.map((f) => (
              <Field
                key={f}
                label={LABELS[f].label + (provider.zeroConfig && f === "domain" ? "（可选）" : "")}
                hint={provider.zeroConfig && f === "domain"
                  ? "留空则从服务商可用域名中随机挑选，可分散注册流量"
                  : LABELS[f].hint}
              >
                <Input
                  type={f === "expiresIn" ? "number" : f === "adminAuth" || f === "apiKey" ? "password" : "text"}
                  placeholder={LABELS[f].placeholder}
                  value={mail[f] ?? ""}
                  onChange={(e) => setM(f, f === "expiresIn" ? +e.target.value || 0 : e.target.value)}
                />
              </Field>
            ))}

            {test && (
              <div className={cn(
                "flex items-start gap-2 rounded-lg px-3 py-2 text-[11px] leading-relaxed",
                test.ok ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive",
              )}>
                {test.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" /> : <XCircle className="mt-0.5 size-3.5 shrink-0" />}
                <span>
                  {test.ok
                    ? <>连接成功，已创建测试邮箱 <span className="font-mono">{test.address}</span>（{test.ms}ms）</>
                    : test.error}
                </span>
              </div>
            )}

            <div className="flex items-center gap-2 border-t pt-3">
              {dirty.mail && (
                <span className="flex items-center gap-1 text-[11px] text-warning">
                  <AlertTriangle className="size-3" /> 有未保存的修改
                </span>
              )}
              <div className="ml-auto flex gap-2">
                <Button size="sm" variant="ghost" loading={busy} onClick={() => run(async () => {
                  // Tests the values on screen, not the saved ones — otherwise
                  // you must save a broken config to discover it is broken.
                  const r = await api.testMail(mailPayload());
                  setTest(r);
                  notify(r.ok ? "ok" : "err", r.ok ? `连接成功：${r.address}` : `连接失败：${r.error}`);
                })}>
                  <FlaskConical className="size-3.5" /> 测试连接
                </Button>
                {dirty.mail && (
                  <Button size="sm" variant="ghost" onClick={() => resetSection("mail")}>
                    <RotateCcw className="size-3.5" /> 撤销
                  </Button>
                )}
                <Button size="sm" variant="primary" loading={busy} disabled={!dirty.mail}
                  onClick={() => saveSection("mail", "已保存")}>
                  <Save className="size-3.5" /> 保存
                </Button>
              </div>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              「测试连接」会真实创建一个临时邮箱，验证地址、凭据与域名是否都正确。
            </p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <UserPlus className="size-4" /> 注册参数
            </CardTitle>
          </CardHeader>
          <CardBody className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <Field label="并发数" hint="同时注册的账号数，1–50">
                <Input type="number" min={1} max={50} value={reg.concurrency ?? 3}
                  onChange={(e) => setR("concurrency", Math.max(1, Math.min(50, +e.target.value || 1)))} />
              </Field>
              <Field label="失败重试次数" hint="仅重试可恢复的错误">
                <Input type="number" min={0} max={10} value={reg.maxRetries ?? 2}
                  onChange={(e) => setR("maxRetries", Math.max(0, Math.min(10, +e.target.value || 0)))} />
              </Field>
              <Field label="Key 名称" hint="创建的 ctx_ key 显示名">
                <Input value={reg.keyName ?? ""} onChange={(e) => setR("keyName", e.target.value)} />
              </Field>
              <Field label="验证码等待（秒）" hint="10–600">
                <Input type="number" min={10} max={600} value={reg.otpTimeoutSec ?? 120}
                  onChange={(e) => setR("otpTimeoutSec", Math.max(10, Math.min(600, +e.target.value || 120)))} />
              </Field>
            </div>

            <Field label="账号密码" hint="留空则每个账号随机生成（更安全）">
              <Input type="password" placeholder="留空表示不修改"
                value={reg.accountPassword ?? ""}
                onChange={(e) => setR("accountPassword", e.target.value)} />
            </Field>

            <div className="divide-y border-t">
              <ToggleRow
                title="跳过邮箱验证"
                desc="上游不强制验证，未验证账号同样获得完整积分。关闭会显著变慢。"
                checked={reg.skipOtp ?? true}
                onChange={(v) => setR("skipOtp", v)}
              />
              <ToggleRow
                title="启用 PoW 求解"
                desc="上游极少要求（实测未触发）。关闭后遇到挑战会直接失败而非消耗 CPU。"
                checked={reg.powEnabled ?? true}
                onChange={(v) => setR("powEnabled", v)}
              />
            </div>

            <SectionActions
              dirty={dirty.reg}
              busy={busy}
              onSave={() => saveSection("reg", "注册参数已保存")}
              onReset={() => resetSection("reg")}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              配置保存在数据库中，优先级高于 .env，重启后依然生效。
            </p>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <ShieldCheck className="size-4" /> 人机验证（Cloudflare Turnstile）
          </CardTitle>
        </CardHeader>
        <CardBody className="space-y-3">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            上游注册 / 登录已启用 Turnstile，令牌通过 <code className="rounded bg-secondary/60 px-1">x-captcha-response</code> 头提交。
            上游会真正向 Cloudflare 校验，伪造令牌返回 403，因此必须真实求解。
          </p>

          <Segmented
            options={[
              { v: "capsolver", label: "CapSolver" },
              { v: "browser", label: "本机浏览器" },
              { v: "off", label: "关闭" },
            ]}
            value={reg.captcha?.mode ?? "capsolver"}
            onChange={(v) => setCap("mode", v)}
          />

          {(reg.captcha?.mode ?? "capsolver") === "capsolver" && (
            <div className="space-y-3">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                调用打码服务，无需浏览器与图形环境 —— 服务器部署首选。按次计费。
              </p>
              <Field label="CapSolver API Key" hint="留空表示保持现有值不变">
                <Input
                  type="password"
                  placeholder={reg.captcha?.apiKeySet ? "已配置，留空则不修改" : "CAP-XXXXXXXX…"}
                  value={reg.captcha?.apiKey ?? ""}
                  onChange={(e) => setCap("apiKey", e.target.value)}
                />
              </Field>
              {!reg.captcha?.apiKeySet && !reg.captcha?.apiKey && (
                <Note tone="warn">未配置 API Key，注册将在人机验证处失败。</Note>
              )}
            </div>
          )}

          {reg.captcha?.mode === "browser" && (
            <div className="space-y-3">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                在本机启动 Chrome / Edge 加载真实验证框求解，免费、无需第三方账号，
                但需要浏览器与图形环境。
              </p>
              <ToggleRow
                title="无头模式"
                desc="实测：无头时 Cloudflare 拒绝签发令牌（60s 无结果）；有头约 9s 成功。建议保持关闭。"
                checked={reg.captcha?.headless ?? false}
                onChange={(v) => setCap("headless", v)}
              />
              {reg.captcha?.headless && (
                <Note tone="warn">
                  无头模式实测无法通过 Cloudflare，开启后注册大概率失败。
                </Note>
              )}
              <Field label="浏览器路径" hint="留空自动探测 Chrome / Edge / Chromium">
                <Input
                  placeholder="留空即自动探测"
                  value={reg.captcha?.browserPath ?? ""}
                  onChange={(e) => setCap("browserPath", e.target.value)}
                />
              </Field>
              {reg.captcha?.browserFound === false && (
                <Note tone="warn">
                  未在本机找到可用浏览器。请填写路径，或改用 CapSolver。
                  Linux 无图形环境可用 <code>xvfb-run</code> 启动本服务。
                </Note>
              )}
              {reg.captcha?.browserFound === true && (
                <Note tone="ok">已检测到可用浏览器。</Note>
              )}
            </div>
          )}

          {reg.captcha?.mode === "off" && (
            <Note tone="warn">
              已关闭求解。上游当前强制人机验证，注册与登录会直接失败。
            </Note>
          )}

          {reg.captcha?.mode !== "off" && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="求解超时（秒）" hint="10–300">
                <Input
                  type="number" min={10} max={300}
                  value={Math.round((reg.captcha?.timeoutMs ?? 120000) / 1000)}
                  onChange={(e) => setCap("timeoutMs",
                    Math.max(10, Math.min(300, +e.target.value || 120)) * 1000)}
                />
              </Field>
              <Field label="Site Key" hint="留空自动从上游读取，可跟随轮换">
                <Input
                  placeholder="自动获取"
                  value={reg.captcha?.siteKey ?? ""}
                  onChange={(e) => setCap("siteKey", e.target.value)}
                />
              </Field>
            </div>
          )}

          <SectionActions
            dirty={dirty.reg}
            busy={busy}
            onSave={() => saveSection("reg", "人机验证设置已保存")}
            onReset={() => resetSection("reg")}
          />
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Database className="size-4" /> 提示词缓存
          </CardTitle>
          <StatusBadge tone={mode === "off" ? "warn" : "success"}>
            {activeMode?.name ?? "手动断点"}
          </StatusBadge>
        </CardHeader>
        <CardBody className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
            <div className="space-y-3">
              {/* Cards rather than a button row: each strategy has a cost
                  consequence that needs a sentence, and a ghost button cannot
                  carry one. */}
              <div className="grid gap-2 sm:grid-cols-3">
                {CACHE_MODES.map((m) => {
                  const active = mode === m.id;
                  return (
                    <button
                      key={m.id}
                      onClick={() => setC("mode", m.id)}
                      className={cn(
                        "rounded-lg border p-3 text-left transition-colors",
                        active ? "border-primary/50 bg-primary/5" : "hover:border-primary/30 hover:bg-muted/40",
                      )}
                    >
                      <div className={cn("text-[13px]", active && "font-medium text-primary")}>
                        {m.name}
                      </div>
                    </button>
                  );
                })}
              </div>
              <p className="rounded-lg bg-muted/50 p-3 text-[11px] leading-relaxed text-muted-foreground">
                {activeMode?.hint}
              </p>
            </div>

            <div className="space-y-3">
              {mode === "manual" && (
                <>
                  <Field label="稳定前缀 TTL" hint="system 提示等不变部分">
                    <Segmented
                      options={TTL_CHOICES.map((t) => ({ v: t.v, label: t.label, hint: t.hint }))}
                      value={cache.ttlStable}
                      onChange={(v) => setC("ttlStable", v)}
                    />
                  </Field>
                  <Field label="会话尾部 TTL" hint="每轮增长的对话尾部">
                    <Segmented
                      options={TTL_CHOICES.map((t) => ({ v: t.v, label: t.label, hint: t.hint }))}
                      value={cache.ttlTail}
                      onChange={(v) => setC("ttlTail", v)}
                    />
                  </Field>
                </>
              )}

              {mode === "auto" && (
                <>
                  <Field label="缓存有效期" hint="网关对它插入的每个断点统一应用">
                    <Segmented
                      options={[
                        { v: "5m" as const, label: "5 分钟" },
                        { v: "1h" as const, label: "1 小时" },
                      ]}
                      value={cache.autoTtl ?? "5m"}
                      onChange={(v) => setC("autoTtl", v)}
                    />
                  </Field>
                  <div className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-[11px] leading-relaxed text-warning">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span>上游对无效的有效期是<strong>静默降级</strong>的（不报错也无警告），因此这里只提供官方支持的两个值。</span>
                  </div>
                </>
              )}

              {mode === "off" && (
                <div className="flex items-start gap-2 rounded-lg bg-muted/50 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
                  <Info className="mt-0.5 size-3.5 shrink-0" />
                  <span>关闭后无可配置项。多轮对话会按完整上下文计费，成本显著上升。</span>
                </div>
              )}
            </div>
          </div>

          <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
            <Info className="mt-0.5 size-3 shrink-0" />
            缓存命中可大幅降低多轮对话成本（读取仅 0.1× 基础价），但每次写入有溢价。
            修改后立即对新请求生效，无需重启。会话粘性会尽量让同一会话落在同一个 key 上，以提高命中率。
          </p>

          <SectionActions
            dirty={dirty.cache}
            busy={busy}
            onSave={() => saveSection("cache", "缓存策略已保存")}
            onReset={() => resetSection("cache")}
          />
        </CardBody>
      </Card>
    </div>
  );
}

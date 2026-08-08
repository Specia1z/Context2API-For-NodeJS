import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import type { CacheSettings } from "@/lib/api";
import { usePoll, useAction } from "@/lib/hooks";
import {
  Card, CardBody, CardHeader, CardTitle, StatusBadge, Button, Input, Field, Switch,
} from "@/components/shared";
import { cn } from "@/lib/utils";
import { Mail, CheckCircle2, XCircle, FlaskConical, Save, Info, Database } from "lucide-react";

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
  { v: 300, label: "5 分钟", hint: "写入 1.25× 基础价" },
  { v: 3600, label: "1 小时", hint: "写入 2× 基础价" },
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

export default function Settings({ notify }: { notify: (k: "ok" | "err", t: string) => void }) {
  const { data, refresh } = usePoll(api.settings, 0);
  const { busy, run } = useAction((m) => notify("err", m));

  const [mail, setMail] = useState<Record<string, any>>({});
  const [reg, setReg] = useState<Record<string, any>>({});
  const [cache, setCache] = useState<Partial<CacheSettings>>({});
  const [dirty, setDirty] = useState(false);
  const [test, setTest] = useState<null | { ok: boolean; address?: string; error?: string; ms: number }>(null);

  // Seed once. This page has no polling for exactly this reason: a refresh
  // mid-edit would silently discard whatever the user was typing.
  useEffect(() => {
    if (data && !dirty) {
      setMail({ ...data.mail });
      setReg({ ...data.registrar });
      setCache({ ...data.cache });
    }
  }, [data, dirty]);

  const provider = PROVIDERS.find((p) => p.id === mail.provider) ?? PROVIDERS[0];
  const setM = (k: string, v: any) => { setMail((m) => ({ ...m, [k]: v })); setDirty(true); setTest(null); };
  const setR = (k: string, v: any) => { setReg((r) => ({ ...r, [k]: v })); setDirty(true); };
  const setC = (k: keyof CacheSettings, v: any) => { setCache((c) => ({ ...c, [k]: v })); setDirty(true); };

  /** Drop masked placeholders so a blank secret means "keep existing". */
  const payload = () => {
    const m: Record<string, any> = { provider: mail.provider };
    for (const f of provider.fields) {
      const v = mail[f];
      if (v === undefined || v === null) continue;
      if (typeof v === "string" && /^\*+$/.test(v)) continue;
      m[f] = v;
    }
    const r: Record<string, any> = {
      concurrency: reg.concurrency, keyName: reg.keyName,
      otpTimeoutSec: reg.otpTimeoutSec, skipOtp: reg.skipOtp,
      maxRetries: reg.maxRetries, powEnabled: reg.powEnabled,
    };
    if (typeof reg.accountPassword === "string" && reg.accountPassword && !/^\*+$/.test(reg.accountPassword)) {
      r.accountPassword = reg.accountPassword;
    }
    return { mail: m, registrar: r, cache };
  };

  const status = data?.status;

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5"><Mail className="size-4" /> 邮箱服务</CardTitle>
          <StatusBadge tone={status?.mailReady ? "success" : "warn"}>
            {status?.mailReady ? <CheckCircle2 className="size-3" /> : <XCircle className="size-3" />}
            {status?.mailReady ? "已就绪" : "未配置"}
          </StatusBadge>
        </CardHeader>
        <CardBody className="space-y-3">
          <div className="flex items-start gap-2 rounded-lg border bg-background p-3 text-xs leading-relaxed text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span>
              注册新账号需要一次性邮箱接收验证码。未配置时其余功能（中继、积分刷新、
              key 下发）均正常，仅「注册」不可用。保存后立即生效，无需重启。
            </span>
          </div>

          {status?.mailError && !status.mailReady && (
            <div className="rounded-lg border border-warning bg-background p-2.5 text-xs text-warning">
              {status.mailError}
            </div>
          )}

          <Field label="服务类型">
            <div className="flex gap-1">
              {PROVIDERS.map((p) => (
                <Button key={p.id} size="sm" variant={mail.provider === p.id ? "primary" : "ghost"}
                  onClick={() => setM("provider", p.id)}>
                  {p.name}
                </Button>
              ))}
            </div>
          </Field>
          <p className="-mt-1 text-[11px] text-muted-foreground">{provider.hint}</p>

          {provider.zeroConfig && (
            <div className="rounded-lg border border-success bg-background p-2.5 text-xs text-success">
              ✓ 该服务无需凭据，直接点「测试连接」即可验证并使用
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
            <div className={cn("rounded-lg border p-2.5 text-xs",
              test.ok
                ? "border-success text-success"
                : "border-destructive text-destructive")}>
              {test.ok
                ? `✓ 连接成功，已创建测试邮箱 ${test.address}（${test.ms}ms）`
                : `✗ ${test.error}`}
            </div>
          )}

          <div className="flex gap-2">
            <Button variant="primary" className="flex-1" loading={busy} onClick={() => run(async () => {
              const r = await api.saveSettings(payload());
              setDirty(false);
              setTest(null);
              notify("ok", r.status.mailReady ? "已保存，邮箱服务已就绪" : "已保存（邮箱仍未就绪）");
              refresh();
            })}>
              <Save className="size-3.5" /> 保存
            </Button>
            <Button loading={busy} onClick={() => run(async () => {
              // Tests the values on screen, not the saved ones — otherwise you
              // must save a broken config to discover it is broken.
              const r = await api.testMail(payload().mail);
              setTest(r);
              notify(r.ok ? "ok" : "err", r.ok ? `连接成功：${r.address}` : `连接失败：${r.error}`);
            })}>
              <FlaskConical className="size-3.5" /> 测试连接
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            「测试连接」会真实创建一个临时邮箱，验证地址、凭据与域名是否都正确。
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>注册参数</CardTitle>
          {dirty && <StatusBadge tone="warn">未保存</StatusBadge>}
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

          <div className="space-y-2.5 border-t pt-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-medium">跳过邮箱验证</div>
                <div className="text-[11px] text-muted-foreground">
                  上游不强制验证，未验证账号同样获得完整积分。关闭会显著变慢。
                </div>
              </div>
              <Switch checked={reg.skipOtp ?? true} onCheckedChange={(v) => setR("skipOtp", v)} />
            </div>
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-medium">启用 PoW 求解</div>
                <div className="text-[11px] text-muted-foreground">
                  上游极少要求（实测未触发）。关闭后遇到挑战会直接失败而非消耗 CPU。
                </div>
              </div>
              <Switch checked={reg.powEnabled ?? true} onCheckedChange={(v) => setR("powEnabled", v)} />
            </div>
          </div>

          <Button variant="primary" className="w-full" loading={busy} disabled={!dirty} onClick={() => run(async () => {
            await api.saveSettings(payload());
            setDirty(false);
            notify("ok", "注册参数已保存");
            refresh();
          })}>
            <Save className="size-3.5" /> 保存
          </Button>
          <p className="text-[11px] text-muted-foreground">
            配置保存在数据库中，优先级高于 .env，重启后依然生效。
          </p>
        </CardBody>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Database className="size-4" /> 提示词缓存
          </CardTitle>
          <StatusBadge tone={cache.mode === "off" ? "warn" : "success"}>
            {CACHE_MODES.find((m) => m.id === cache.mode)?.name ?? "手动断点"}
          </StatusBadge>
        </CardHeader>
        <CardBody className="space-y-3">
          <div className="flex items-start gap-2 rounded-lg border bg-background p-3 text-xs leading-relaxed text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span>
              缓存命中可大幅降低多轮对话成本（读取仅 0.1× 基础价），但每次写入有溢价。
              修改后立即对新请求生效，无需重启。会话粘性会尽量让同一会话落在同一个 key 上，
              以提高命中率。
            </span>
          </div>

          <Field label="缓存策略">
            <div className="flex gap-1">
              {CACHE_MODES.map((m) => (
                <Button key={m.id} size="sm" variant={(cache.mode ?? "manual") === m.id ? "primary" : "ghost"}
                  onClick={() => setC("mode", m.id)}>
                  {m.name}
                </Button>
              ))}
            </div>
          </Field>
          <p className="-mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {CACHE_MODES.find((m) => m.id === (cache.mode ?? "manual"))?.hint}
          </p>

          {(cache.mode ?? "manual") === "manual" && (
            <div className="grid grid-cols-2 gap-3 border-t pt-3">
              <Field label="稳定前缀 TTL" hint="system 提示等不变部分">
                <div className="flex gap-1">
                  {TTL_CHOICES.map((t) => (
                    <Button key={t.v} size="sm" variant={cache.ttlStable === t.v ? "primary" : "ghost"}
                      onClick={() => setC("ttlStable", t.v)}>
                      {t.label}
                    </Button>
                  ))}
                </div>
              </Field>
              <Field label="会话尾部 TTL" hint="每轮增长的对话尾部">
                <div className="flex gap-1">
                  {TTL_CHOICES.map((t) => (
                    <Button key={t.v} size="sm" variant={cache.ttlTail === t.v ? "primary" : "ghost"}
                      onClick={() => setC("ttlTail", t.v)}>
                      {t.label}
                    </Button>
                  ))}
                </div>
              </Field>
            </div>
          )}

          {(cache.mode ?? "manual") === "auto" && (
            <div className="space-y-3 border-t pt-3">
              <Field label="缓存有效期" hint="网关对它插入的每个断点统一应用">
                <div className="flex gap-1">
                  {(["5m", "1h"] as const).map((t) => (
                    <Button key={t} size="sm" variant={(cache.autoTtl ?? "5m") === t ? "primary" : "ghost"}
                      onClick={() => setC("autoTtl", t)}>
                      {t === "5m" ? "5 分钟" : "1 小时"}
                    </Button>
                  ))}
                </div>
              </Field>
              <div className="rounded-lg border border-warning bg-background p-2.5 text-[11px] leading-relaxed text-warning">
                上游对无效的有效期是<strong>静默降级</strong>的（不会报错也无警告），
                因此这里只提供官方支持的两个值。
              </div>
            </div>
          )}

          <Button variant="primary" className="w-full" loading={busy} disabled={!dirty} onClick={() => run(async () => {
            await api.saveSettings(payload());
            setDirty(false);
            notify("ok", "缓存策略已保存");
            refresh();
          })}>
            <Save className="size-3.5" /> 保存
          </Button>
        </CardBody>
      </Card>
    </div>
  );
}

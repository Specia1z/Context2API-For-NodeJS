import { useCallback, useEffect, useState } from "react";
import { api, setToken, setUnauthorizedHandler, getToken } from "@/lib/api";
import { useToasts } from "@/lib/hooks";
import { Button, Card, CardBody, Input, StatusBadge, Spinner } from "@/components/shared";
import { cn } from "@/lib/utils";
import { ThemeToggle } from "@/components/ThemeToggle";
import Overview from "@/pages/Overview";
import Accounts from "@/pages/Accounts";
import Register from "@/pages/Register";
import Usage from "@/pages/Usage";
import Automation from "@/pages/Automation";
import Playground from "@/pages/Playground";
import Settings from "@/pages/Settings";
import Models from "@/pages/Models";
import {
  LayoutDashboard, Users, UserPlus, BarChart3, Bot, FlaskConical, LogOut, CheckCircle2, XCircle, Info, SlidersHorizontal, Boxes,
} from "lucide-react";

// `pool: true` marks a tab that needs the account-pool API. With POOL_MODE=off
// those routes do not exist, so the tabs are hidden instead of rendering panels
// that fail every request.
const TABS = [
  { id: "overview", label: "总览", icon: LayoutDashboard, El: Overview, pool: false },
  { id: "accounts", label: "账号", icon: Users, El: Accounts, pool: true },
  { id: "register", label: "注册", icon: UserPlus, El: Register, pool: true },
  { id: "usage", label: "用量", icon: BarChart3, El: Usage, pool: true },
  { id: "automation", label: "自动化", icon: Bot, El: Automation, pool: true },
  { id: "models", label: "模型", icon: Boxes, El: Models, pool: false },
  { id: "playground", label: "测试", icon: FlaskConical, El: Playground, pool: false },
  { id: "settings", label: "设置", icon: SlidersHorizontal, El: Settings, pool: true },
] as const;

type TabId = (typeof TABS)[number]["id"];

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  // False when POOL_MODE=off: the /api/* routes do not exist, so the pool-only
  // tabs are hidden rather than left to fail one request at a time.
  const [poolAvailable, setPoolAvailable] = useState(true);
  const [password, setPassword] = useState("");
  const [loginErr, setLoginErr] = useState("");
  const [busy, setBusy] = useState(false);
  // Survives reload so a refresh doesn't bounce you back to the overview.
  const [tab, setTab] = useState<TabId>(
    () => (localStorage.getItem("c2a.tab") as TabId) || "overview",
  );
  const toasts = useToasts();

  const notify = useCallback(
    (kind: "ok" | "err", text: string) => (kind === "ok" ? toasts.ok(text) : toasts.err(text)),
    [toasts],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => setAuthed(false));
    api.poolHealth()
      .then((h) => {
        setPoolAvailable(true);
        setAuthRequired(h.auth_required);
        // With auth off, or a token already stored, go straight in — the first
        // real API call will bounce us back to login if the token is stale.
        setAuthed(!h.auth_required || !!getToken());
      })
      .catch((e) => {
        // A 404 here means the pool router is not mounted (POOL_MODE=off), NOT
        // that the user is unauthenticated. Blocking on a login screen in that
        // case is a dead end: there is nothing to log into, and the relay-only
        // panels (overview, usage, playground) work fine without a pool.
        if (e?.status === 404) {
          setPoolAvailable(false);
          setAuthRequired(false);
          setAuthed(true);
        } else {
          setAuthed(false);
        }
      });
  }, []);

  useEffect(() => { localStorage.setItem("c2a.tab", tab); }, [tab]);

  const login = async () => {
    setBusy(true);
    setLoginErr("");
    try {
      const r = await api.login(password);
      setToken(r.token);
      setAuthed(true);
    } catch (e: any) {
      setLoginErr(e?.message ?? "登录失败");
    } finally {
      setBusy(false);
    }
  };

  if (authed === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner className="size-6" />
      </div>
    );
  }

  if (!authed) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <Card className="animate-in w-full max-w-sm">
          <CardBody className="space-y-4">
            <div className="text-center">
              <div className="text-lg font-semibold">Context2API</div>
              <div className="mt-1 text-xs text-muted-foreground">
                {authRequired ? "请输入管理密码" : "未设置密码，直接进入"}
              </div>
            </div>
            {authRequired && (
              <Input
                type="password"
                placeholder="管理密码"
                value={password}
                autoFocus
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && login()}
              />
            )}
            {loginErr && <div className="text-xs text-destructive">{loginErr}</div>}
            <Button variant="primary" className="w-full" loading={busy} onClick={login}>
              进入控制台
            </Button>
          </CardBody>
        </Card>
      </div>
    );
  }

  const visibleTabs = TABS.filter((t) => poolAvailable || !t.pool);
  const Active = visibleTabs.find((t) => t.id === tab)?.El ?? Overview;

  return (
    <div className="flex h-full flex-col">
      {/* Two rows: identity + global actions on top, navigation below. Cramming
          both into one row forced the tabs to compete with the brand for space
          and left no room for an active-state indicator. */}
      <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1500px] items-center gap-3 px-5 pt-3">
          <div className="flex items-center gap-2.5">
            <div className="grid size-7 place-items-center rounded-lg bg-primary text-[13px] font-bold text-primary-foreground">
              C
            </div>
            <span className="text-[15px] font-semibold tracking-tight">Context2API</span>
            <StatusBadge tone="info" className="h-5 px-1.5 text-[10px]">v2</StatusBadge>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <ThemeToggle />
            {authRequired && (
              <Button size="sm" variant="ghost" onClick={() => { setToken(""); setAuthed(false); }}>
                <LogOut className="size-3.5" /> 退出
              </Button>
            )}
          </div>
        </div>

        <nav className="mx-auto flex max-w-[1500px] gap-1 overflow-x-auto px-5">
          {visibleTabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={cn(
                "relative flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] transition-colors",
                // Underline indicator instead of a filled pill: it marks the
                // active tab without adding another filled surface to a page
                // that is already all cards.
                "after:absolute after:inset-x-1 after:-bottom-px after:h-0.5 after:rounded-full after:transition-colors",
                tab === t.id
                  ? "font-medium text-foreground after:bg-primary"
                  : "text-muted-foreground after:bg-transparent hover:text-foreground",
              )}
            >
              <t.icon className="size-4" />
              {t.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto w-full max-w-[1500px] flex-1 space-y-4 p-5">
        {!poolAvailable && (
          <Card className="border-warning">
            <CardBody className="flex items-start gap-2 py-2.5 text-sm">
              <Info className="mt-0.5 size-4 shrink-0 text-warning" />
              <span>
                号池未启用，仅显示中继相关面板。如需账号管理与自动补号，
                请在 <code className="rounded bg-accent px-1">.env</code> 中设置{" "}
                <code className="rounded bg-accent px-1">POOL_MODE=embedded</code> 后重启。
              </span>
            </CardBody>
          </Card>
        )}
        <Active notify={notify} />
      </main>

      <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2">
        {toasts.toasts.map((t) => (
          <Card key={t.id} className="animate-in pointer-events-auto">
            <CardBody className="flex items-start gap-2 py-2.5 text-sm">
              {t.kind === "ok" && <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />}
              {t.kind === "err" && <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" />}
              {t.kind === "info" && <Info className="mt-0.5 size-4 shrink-0 text-primary" />}
              <span className="break-words">{t.text}</span>
            </CardBody>
          </Card>
        ))}
      </div>
    </div>
  );
}

/**
 * Login landing page.
 *
 * Everything here renders BEFORE authentication, so it is visible to anyone who
 * can reach the port. That constrains the content: no live figures (model
 * count, key count, request volume), no repository link, no hint about whether
 * a password is configured. Those would tell an unauthenticated visitor how
 * large the deployment is and how it is built — useful to nobody except someone
 * probing it.
 *
 * What remains is deliberately generic: what the service is, and a way in.
 *
 * Animation is limited to components that need no runtime beyond CSS. React
 * Bits' ambient backgrounds all require ogl or three.js, and its text effects
 * render `motion.*` elements which pull in motion's DOM layer — measured at
 * ~115 KB on a bundle that ships inlined in a single HTML file.
 */
import { Button, Input } from "@/components/shared";
import { AuroraBackground } from "@/components/AuroraBackground";
import BlurText from "@/components/bits/BlurText";
import ShinyText from "@/components/bits/ShinyText";
import { ThemeToggle } from "@/components/ThemeToggle";
import { cn } from "@/lib/utils";
import { ArrowRight, Lock } from "lucide-react";

export default function Login({
  authRequired, password, setPassword, loginErr, busy, onLogin,
}: {
  authRequired: boolean;
  password: string;
  setPassword: (v: string) => void;
  loginErr: string;
  busy: boolean;
  onLogin: () => void;
}) {
  return (
    <div className="relative flex min-h-full flex-col overflow-hidden">
      <AuroraBackground />

      <header className="relative z-10 flex items-center gap-2.5 px-5 py-4">
        <div className="grid size-7 place-items-center rounded-lg bg-primary text-[13px] font-bold text-primary-foreground">
          C
        </div>
        <span className="text-[15px] font-semibold tracking-tight">Context2API</span>
        <div className="ml-auto">
          <ThemeToggle />
        </div>
      </header>

      <main className="relative z-10 flex flex-1 items-center justify-center px-5 py-8">
        <div className="w-full max-w-[380px]">
          <div className="mb-7 text-center">
            <BlurText
              text="API 中继控制台"
              className="justify-center text-[26px] font-semibold leading-tight tracking-tight"
              delay={70}
              animateBy="words"
            />
            <p className="mt-2 text-[13px] text-muted-foreground">
              请登录以继续
            </p>
          </div>

          <div className="rounded-2xl border bg-card/80 p-6 shadow-[var(--shadow-raised)] backdrop-blur-md">
            <div className="flex items-center gap-2.5">
              <span className="grid size-8 place-items-center rounded-lg bg-primary/10 text-primary">
                <Lock className="size-4" />
              </span>
              <div className="text-[14px] font-medium">身份验证</div>
            </div>

            <div className="mt-5 space-y-3">
              {/*
                The field is rendered whether or not a password is configured.
                Hiding it when auth is off would advertise an unprotected
                instance to anyone who loads the page.
              */}
              <div>
                <Input
                  type="password"
                  placeholder="管理密码"
                  value={password}
                  autoFocus
                  className={cn("h-10", loginErr && "border-destructive")}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !busy && onLogin()}
                />
                {loginErr && (
                  <div className="mt-1.5 text-[11px] text-destructive">{loginErr}</div>
                )}
              </div>

              <Button
                variant="primary"
                className="h-10 w-full"
                loading={busy}
                onClick={onLogin}
              >
                <ShinyText
                  text={authRequired ? "登录" : "进入控制台"}
                  className="text-[13px] font-medium"
                  color="currentColor"
                  speed={3}
                />
                <ArrowRight className="size-3.5" />
              </Button>
            </div>
          </div>

          <p className="mt-4 text-center text-[11px] text-muted-foreground">
            凭据仅保存在本地浏览器
          </p>
        </div>
      </main>

      <footer className="relative z-10 px-5 py-4 text-center text-[11px] text-muted-foreground">
        Context2API
      </footer>
    </div>
  );
}

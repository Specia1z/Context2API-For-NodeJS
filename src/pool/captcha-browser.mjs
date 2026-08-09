/**
 * Browser-based Turnstile solver — drives a local Chrome over CDP.
 *
 * Why this exists alongside CapSolver: it is free and needs no third-party
 * account. The tradeoff is that it needs a real browser on the host.
 *
 * Measured 2026-08-09 against the live site key:
 *   headed          → token in ~9s, accepted by upstream siteverify
 *   --headless=new  → no token within 60s (Cloudflare declines to issue one)
 * So `headless: true` is documented as the fast path but genuinely does NOT
 * work for this site key; the default is headed and we warn when overridden.
 *
 * The site key is bound to workspace.context.ai, so a widget rendered on
 * localhost is rejected. We therefore navigate to a URL on the REAL origin and
 * use CDP request interception (Fetch.fulfillRequest) to serve our own widget
 * page from it. No traffic to that path ever reaches upstream.
 *
 * Expect NO visible checkbox: this site key is configured invisible/managed,
 * so Cloudflare fires the callback without rendering an iframe at all
 * (measured: container has content, zero iframes). An empty-looking window is
 * the success path, not a hang.
 *
 * Zero new dependencies: Node 24 ships a native WebSocket, which is all CDP
 * needs.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.captcha.browser");

/** Path on the target origin we hijack. Must not collide with a real route. */
const SOLVER_PATH = "/__captcha_solver";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export function findBrowser(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : null;
  return CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

const widgetPage = (siteKey) => `<!DOCTYPE html><html><head>
<meta charset="utf-8">
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__cb" async defer></script>
<style>
 body{font:13px/1.6 system-ui,sans-serif;margin:0;padding:20px;color:#1f2328}
 .s{display:flex;align-items:center;gap:8px}
 .d{width:8px;height:8px;border-radius:50%;background:#d4a72c;animation:p 1s infinite}
 .ok .d{background:#1a7f37;animation:none} .er .d{background:#cf222e;animation:none}
 @keyframes p{50%{opacity:.3}}
 #w{margin-top:12px}
</style></head><body>
<div class="s" id="s"><span class="d"></span><span id="m">正在完成人机验证…</span></div>
<div id="w"></div>
<script>
window.__token=null;window.__err=null;
var s=document.getElementById('s'),m=document.getElementById('m');
function __cb(){turnstile.render('#w',{sitekey:${JSON.stringify(siteKey)},
  callback:function(t){window.__token=t;s.className='s ok';m.textContent='验证通过，窗口即将关闭';},
  'error-callback':function(e){window.__err=String(e);s.className='s er';m.textContent='验证失败: '+e;}});}
</script></body></html>`;

const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(new Error("aborted"));
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }, { once: true });
});

/**
 * Ask the OS for a free port, then release it.
 *
 * A derived port (e.g. `9200 + Date.now() % 700`) collides hard under
 * concurrent registration: with concurrency=3 all three solves enter within
 * the same millisecond and compute the SAME port. Chrome does not fail loudly
 * on a taken debugging port — the losers still open a window but never expose
 * a debugger, so the solve sits at about:blank until it times out. That is
 * exactly the "window opens but the captcha never loads" symptom.
 *
 * There is still a theoretical race between closing this probe socket and
 * Chrome binding, but the window is microseconds and the kernel avoids
 * recently-used ports — vastly safer than a clock-derived guess.
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Minimal CDP client over the page's debugger socket. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("CDP 连接失败"));
  });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method) events.push(msg);
  };
  return {
    events,
    send(method, params = {}) {
      return new Promise((res) => {
        const i = ++id;
        pending.set(i, res);
        ws.send(JSON.stringify({ id: i, method, params }));
      });
    },
    close: () => ws.close(),
  };
}


/**
 * Delete a browser profile once the process has released it.
 *
 * kill() only signals; deleting straight away silently fails because Chrome's
 * children still hold the directory, and `force: true` hides the error.
 * Measured: hundreds of orphaned profiles accumulated in temp before this.
 */
async function removeProfile(dir, child) {
  for (let i = 0; i < 20 && child?.exitCode === null; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch { /* retry while handles drain */ }
    await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
  }
}

/** Exposed for the port-collision regression test. */
export const __freePortForTest = freePort;

/** Shared with captcha-session.mjs, which needs the same UA treatment. */
export { headlessUa };

/**
 * The UA to run headless under, with "HeadlessChrome" stripped.
 *
 * Derived from the installed browser instead of a pinned string: a hardcoded
 * "Chrome/151" keeps working while the real browser moves to 155, and a UA
 * that disagrees with the binary is exactly the mismatch anti-bot checks look
 * for.
 *
 * Obtained by launching once against /json/version — `chrome --version` writes
 * nothing usable to stdout on Windows. That costs ~2s, so the answer is cached
 * per executable for the process lifetime; a browser upgrade mid-run is not
 * worth re-probing for.
 */
const uaCache = new Map();

async function headlessUa(exe) {
  if (uaCache.has(exe)) return uaCache.get(exe);

  const fallback =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

  const probePort = await freePort();
  const probeProfile = mkdtempSync(join(tmpdir(), "ctx-ua-"));
  const child = spawn(exe, [
    "--headless=new", `--remote-debugging-port=${probePort}`,
    `--user-data-dir=${probeProfile}`, "--no-first-run",
    "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore" });

  try {
    for (let i = 0; i < 40; i++) {
      try {
        const v = await (await fetch(`http://127.0.0.1:${probePort}/json/version`)).json();
        const ua = String(v["User-Agent"] || "").replace(/HeadlessChrome/g, "Chrome");
        if (ua) {
          uaCache.set(exe, ua);
          log.debug("已探测浏览器 UA", { ua });
          return ua;
        }
        break;
      } catch { await sleep(250); }
    }
  } finally {
    try { child.kill(); } catch { /* already gone */ }
    await removeProfile(probeProfile, child);
  }

  log.warn("无法探测浏览器 UA，使用兜底值", { fallback });
  uaCache.set(exe, fallback);
  return fallback;
}

/**
 * Launch a browser, render the real Turnstile widget, return its token.
 *
 * @param {object} o
 * @param {string} o.websiteURL  origin whose site key we solve for
 * @param {string} o.websiteKey  Turnstile site key
 * @param {boolean} [o.headless] see the module note — false is what works
 * @param {string} [o.browserPath]
 * @param {string} [o.proxy]     e.g. http://user:pass@host:port
 * @param {number} [o.timeoutMs]
 * @param {AbortSignal} [o.signal]
 */
export async function solveWithBrowser({
  websiteURL,
  websiteKey,
  headless = false,
  browserPath = "",
  proxy = "",
  timeoutMs = 120_000,
  signal,
  port = 0,
}) {
  const exe = findBrowser(browserPath);
  if (!exe) {
    throw new Error(
      "未找到可用浏览器（Chrome / Edge / Chromium）。请安装，或设置 CAPTCHA_BROWSER_PATH，" +
      "或改用 CAPTCHA_MODE=capsolver",
    );
  }
  // Chrome's --proxy-server takes no credentials: it answers an authenticated
  // proxy with an interactive auth prompt nobody is there to fill in, and then
  // every request — including the Turnstile script — fails. Failing loudly
  // beats a 2-minute timeout with an empty window.
  if (proxy && /^[a-z]+:\/\/[^/@]*@/i.test(proxy)) {
    throw new Error(
      "浏览器模式不支持带账号密码的代理（Chrome --proxy-server 无法传认证信息）。" +
      "Turnstile 令牌与出口 IP 无关，无需通过代理求解。",
    );
  }

  const origin = new URL(websiteURL).origin;
  const target = origin + SOLVER_PATH;
  // Kernel-assigned: see freePort. A clock-derived port made concurrent
  // registrations collide and hang.
  const debugPort = port || await freePort();
  const profile = mkdtempSync(join(tmpdir(), "ctx-captcha-"));

  const args = [
    // The UA must be set as a LAUNCH FLAG, not via CDP.
    //
    // Network.setUserAgentOverride does change navigator.userAgent and the
    // outgoing UA header — verified both — yet Turnstile still refused to
    // issue a token (0/6, versus 6/6 with the flag). Cloudflare is evidently
    // reading something the post-launch override does not reach, most likely
    // the Sec-CH-UA client hints, which Chrome derives at startup.
    //
    // So the version has to come from somewhere at launch time; see
    // headlessUa(), which probes the installed browser once and caches it
    // rather than pinning a number that goes stale.
    ...(headless ? ["--headless=new", "--disable-gpu", `--user-agent=${await headlessUa(exe)}`] : []),
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    // NOTE: --disable-blink-features=AutomationControlled was here to hide the
    // `navigator.webdriver` tell. Measured 2026-08-09: webdriver is already
    // false with a plain CDP attach (that flag only matters under
    // --enable-automation, which we don't pass), so it bought nothing and cost
    // a yellow "unsupported flag" infobar on every solve. Removed.
    "--window-size=420,300",
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    "about:blank",
  ];

  const child = spawn(exe, args, { stdio: "ignore", detached: false });
  let cdp = null;
  const t0 = Date.now();

  try {
    // Wait for the debugging endpoint to come up.
    let version = null;
    let lastErr = "";
    for (let i = 0; i < 60; i++) {
      if (Date.now() - t0 > timeoutMs) break;
      // If Chrome died outright (bad flag, missing lib), stop immediately
      // instead of polling a port that will never open.
      if (child.exitCode !== null) {
        throw new Error(`浏览器意外退出（code ${child.exitCode}）`);
      }
      try {
        version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
        break;
      } catch (e) { lastErr = e.message; await sleep(250, signal); }
    }
    if (!version) throw new Error(`浏览器调试端口未就绪（:${debugPort}）${lastErr ? " — " + lastErr : ""}`);

    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const page = list.find((t) => t.type === "page");
    if (!page?.webSocketDebuggerUrl) throw new Error("未找到浏览器页面目标");

    cdp = await connect(page.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    // Intercept only our synthetic path — everything else (including the
    // Turnstile script itself) loads normally.
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: target, requestStage: "Request" }],
    });

    const nav = cdp.send("Page.navigate", { url: target });

    // Serve the widget page from the real origin so the site key validates.
    let injected = false;
    for (let i = 0; i < 80 && !injected; i++) {
      const ev = cdp.events.find((e) => e.method === "Fetch.requestPaused");
      if (ev) {
        await cdp.send("Fetch.fulfillRequest", {
          requestId: ev.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: Buffer.from(widgetPage(websiteKey)).toString("base64"),
        });
        injected = true;
        break;
      }
      await sleep(150, signal);
    }
    if (!injected) throw new Error("注入验证框失败");
    await nav;

    for (;;) {
      if (signal?.aborted) throw new Error("aborted");
      if (Date.now() - t0 > timeoutMs) {
        // Report what the page actually saw. A bare "timed out" gives nothing
        // to act on, and this path only fails on someone else's machine.
        let diag = "";
        try {
          const d = await cdp.send("Runtime.evaluate", {
            expression: `JSON.stringify({
              api: typeof turnstile,
              ready: document.readyState,
              scripts: [...document.scripts].map(s=>s.src).filter(Boolean).length,
              inner: (document.querySelector('#w')||{}).innerHTML ? 1 : 0,
              err: window.__err || null
            })`,
            returnByValue: true,
          });
          diag = d.result?.result?.value || "";
        } catch { /* page may be gone */ }
        const hint = diag.includes('"api":"undefined"')
          ? "；Turnstile 脚本未能加载，通常是本机无法访问 challenges.cloudflare.com（代理/防火墙/DNS）"
          : "";
        throw new Error(
          `浏览器求解超时（${Math.round(timeoutMs / 1000)}s）${hint}` +
          (headless ? "；无头模式成功率略低于有头，可改用 headless=false 对比" : "") +
          (diag ? ` | 页面状态: ${diag}` : ""),
        );
      }
      const r = await cdp.send("Runtime.evaluate", {
        expression: "JSON.stringify({t:window.__token,e:window.__err})",
        returnByValue: true,
      });
      const v = JSON.parse(r.result?.result?.value || "{}");
      if (v.t) {
        log.debug("浏览器求解成功", { ms: Date.now() - t0 });
        return v.t;
      }
      if (v.e) throw new Error(`Turnstile 报错: ${v.e}`);
      await sleep(400, signal);
    }
  } finally {
    try { cdp?.close(); } catch { /* already gone */ }
    try { child.kill(); } catch { /* already gone */ }
    // Best-effort: the profile dir is a temp dir, and Chrome may still hold a
    // handle for a moment on Windows.
    await removeProfile(profile, child);
  }
}

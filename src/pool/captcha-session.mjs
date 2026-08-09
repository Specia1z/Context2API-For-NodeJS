/**
 * A browser kept open across several Turnstile solves.
 *
 * Registration needs two tokens (sign-up, then sign-in) and tokens are strictly
 * single-use — verified: replaying one yields
 * `403 {"code":"VERIFICATION_FAILED"}`. So the second token has to be solved
 * fresh, and solving it in a NEW browser is what was failing: measured, the
 * second launch timed out after 120s with the widget rendered but no callback,
 * roughly 9 seconds after the first succeeded.
 *
 * Reusing one browser fixes that, because the profile already holds
 * Cloudflare's clearance state. Measured on the same host:
 *
 *   new browser each time : 9.4s, then 120s timeout (failed)
 *   one browser, two calls: 3.7s, then 2.7s (both succeeded)
 *
 * Callers must close() — the process would otherwise outlive the registration.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, __freePortForTest as freePort, headlessUa } from "./captcha-browser.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.captcha.session");

const SOLVER_PATH = "/__captcha_solver";

const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(new Error("aborted"));
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }, { once: true });
});

/**
 * The page exposes __solve() so each call renders a FRESH widget.
 *
 * Re-rendering into the same container returns the same cached token, which is
 * useless here: the second request needs a token that has not been verified
 * yet. Each call therefore appends a new host element.
 */
const pageHtml = (siteKey) => `<!DOCTYPE html><html><head><meta charset="utf-8">
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>body{font:13px system-ui;margin:0;padding:16px}</style>
</head><body>
<div id="s">正在完成人机验证…</div>
<script>
window.__ready = () => typeof turnstile !== 'undefined';
window.__solve = (timeoutMs) => new Promise((res, rej) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  try {
    turnstile.render(host, {
      sitekey: ${JSON.stringify(siteKey)},
      callback: (t) => res(t),
      'error-callback': (e) => rej(new Error('turnstile: ' + e)),
    });
  } catch (e) { rej(e); return; }
  setTimeout(() => rej(new Error('timeout')), timeoutMs);
});
</script></body></html>`;

class CdpConn {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) this.events.push(msg);
    };
  }

  send(method, params = {}) {
    return new Promise((resolve) => {
      const i = ++this.id;
      this.pending.set(i, resolve);
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

export class CaptchaSession {
  /**
   * @param {{origin: string, siteKey: string, headless?: boolean,
   *          browserPath?: string, timeoutMs?: number, signal?: AbortSignal}} opts
   */
  constructor({ origin, siteKey, headless = true, browserPath = "", timeoutMs = 90_000, signal }) {
    this.origin = origin.replace(/\/+$/, "");
    this.siteKey = siteKey;
    this.headless = headless;
    this.browserPath = browserPath;
    this.timeoutMs = timeoutMs;
    this.signal = signal;
    this.child = null;
    this.cdp = null;
    this.profileDir = null;
    this.solves = 0;
  }

  /** Launch and navigate. Safe to call once; later calls are no-ops. */
  async open() {
    if (this.cdp) return;
    const exe = findBrowser(this.browserPath);
    if (!exe) throw new Error("未找到可用浏览器（Chrome / Edge / Chromium）");

    const port = await freePort();
    this.profileDir = mkdtempSync(join(tmpdir(), "ctx-cs-"));
    const target = this.origin + SOLVER_PATH;

    // UA must be a LAUNCH FLAG, not a CDP override.
    //
    // Network.setUserAgentOverride does change navigator.userAgent and the
    // outgoing header, yet Turnstile still refuses to issue a token — measured
    // 0/6 that way versus 6/6 with the flag. Cloudflare reads something the
    // post-launch override never reaches, most likely the Sec-CH-UA client
    // hints Chrome fixes at startup. (I rebuilt this file with the CDP variant
    // and the first solve timed out again, which is how it resurfaced.)
    const ua = await headlessUa(exe);

    const args = [
      ...(this.headless ? ["--headless=new", "--disable-gpu", `--user-agent=${ua}`] : []),
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profileDir}`,
      "--no-first-run", "--no-default-browser-check",
      "--window-size=420,300",
      "about:blank",
    ];
    this.child = spawn(exe, args, { stdio: "ignore" });

    const t0 = Date.now();
    let version = null;
    for (let i = 0; i < 60 && !version; i++) {
      if (Date.now() - t0 > this.timeoutMs) break;
      if (this.child.exitCode !== null) throw new Error(`浏览器退出 code ${this.child.exitCode}`);
      try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); }
      catch { await sleep(250, this.signal); }
    }
    if (!version) throw new Error(`浏览器调试端口未就绪（:${port}）`);

    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = list.find((t) => t.type === "page");
    if (!page?.webSocketDebuggerUrl) throw new Error("未找到浏览器页面目标");

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = () => rej(new Error("CDP 连接失败"));
    });
    this.cdp = new CdpConn(ws);

    await this.cdp.send("Page.enable");
    await this.cdp.send("Runtime.enable");

    // The site key is bound to the real origin, so serve our page FROM it.
    await this.cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: target, requestStage: "Request" }],
    });
    const nav = this.cdp.send("Page.navigate", { url: target });

    let injected = false;
    for (let i = 0; i < 80 && !injected; i++) {
      const ev = this.cdp.events.find((e) => e.method === "Fetch.requestPaused");
      if (ev) {
        await this.cdp.send("Fetch.fulfillRequest", {
          requestId: ev.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: Buffer.from(pageHtml(this.siteKey)).toString("base64"),
        });
        injected = true;
      } else await sleep(150, this.signal);
    }
    if (!injected) throw new Error("注入验证框失败");
    await nav;

    // Wait for the Turnstile script to define its global.
    //
    // `typeof turnstile !== 'undefined'` alone is not enough: the object appears
    // before the script has finished wiring itself up, and rendering into that
    // window produced a callback that never fired (the first solve timed out
    // while a manual probe with a fixed 2.5s pause worked). Waiting for
    // turnstile.render to actually be a function, plus a short settle, is what
    // makes the first solve as reliable as later ones.
    let ready = false;
    for (let i = 0; i < 80; i++) {
      const r = await this.cdp.send("Runtime.evaluate", {
        expression: "typeof turnstile !== 'undefined' && typeof turnstile.render === 'function'",
        returnByValue: true,
      });
      if (r.result?.result?.value === true) { ready = true; break; }
      await sleep(250, this.signal);
    }
    if (!ready) {
      throw new Error("Turnstile 脚本未加载（可能无法访问 challenges.cloudflare.com）");
    }
    await sleep(1200, this.signal);
  }

  /** Solve once. Each call renders a fresh widget, so tokens are distinct. */
  async solve() {
    if (!this.cdp) await this.open();
    const t0 = Date.now();
    const r = await this.cdp.send("Runtime.evaluate", {
      expression: `window.__solve(${this.timeoutMs})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(`求解失败: ${r.result.exceptionDetails.text ?? "unknown"}`);
    }
    const token = r.result?.result?.value;
    if (typeof token !== "string" || !token) {
      throw new Error(`未取得令牌: ${JSON.stringify(r.result?.result ?? {}).slice(0, 120)}`);
    }
    this.solves++;
    log.debug("会话内求解成功", { n: this.solves, ms: Date.now() - t0 });
    return token;
  }

  async close() {
    this.cdp?.close();
    this.cdp = null;
    try { this.child?.kill(); } catch { /* already gone */ }
    this.child = null;
    if (this.profileDir) {
      const dir = this.profileDir;
      this.profileDir = null;
      // Retry: deleting right after kill() silently fails while Chrome's
      // children still hold the directory open.
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          rmSync(dir, { recursive: true, force: true });
          if (!existsSync(dir)) break;
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
      }
    }
  }
}

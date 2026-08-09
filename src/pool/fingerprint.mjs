/**
 * Real device fingerprints, computed by a real browser.
 *
 * The upstream's own algorithm (from its bundle) is:
 *   ipe(): sha256(JSON.stringify({screenResolution, colorDepth, pixelRatio,
 *          platform, hardwareConcurrency, deviceMemory, timezone, canvas,
 *          webgl, fonts, maxTouchPoints})).slice(0, 20)
 *
 * We run that in an actual Chrome, on the real origin, so `canvas` is genuine
 * rendered output and `fonts` is a genuine metric-based probe — values no
 * offline generator can fabricate convincingly.
 *
 * Two things make this non-trivial:
 *
 *   · The raw values from a headless browser are themselves a giveaway.
 *     Measured on this host: screenResolution [800,600] (headless default,
 *     identical for every run), webgl "ANGLE (Microsoft, Microsoft Basic
 *     Render Driver…)" (software rendering, no GPU), maxTouchPoints 10.
 *     Using them verbatim would stamp every account with the same
 *     unmistakable headless signature.
 *
 *   · So we override the environment BEFORE the page computes anything, per
 *     account: screen metrics, GPU strings, core/memory counts, timezone. The
 *     page then hashes those overridden-but-plausible values together with a
 *     genuinely rendered canvas. The canvas output shifts with the overridden
 *     GPU too, because rendering goes through the same spoofed WebGL context.
 *
 * crypto.subtle is only available in a secure context, which is why the script
 * must execute on the site's own https page rather than about:blank.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { randomInt } from "node:crypto";
import { findBrowser } from "./captcha-browser.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.fingerprint");

/** Coherent hardware profiles — see device.mjs for why consistency matters. */
const PROFILES = [
  {
    platform: "Win32",
    vendor: "Google Inc. (NVIDIA)",
    renderers: [
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    ],
    screens: [[1920, 1080], [2560, 1440], [1536, 864], [1366, 768]],
    ratios: [1, 1.25, 1.5],
    touch: 0,
  },
  {
    platform: "Win32",
    vendor: "Google Inc. (Intel)",
    renderers: [
      "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
    ],
    screens: [[1920, 1080], [1366, 768], [1600, 900]],
    ratios: [1, 1.25],
    touch: 0,
  },
  {
    platform: "MacIntel",
    vendor: "Apple Inc.",
    renderers: ["Apple M1", "Apple M2", "Apple M3", "Apple M1 Pro"],
    screens: [[1440, 900], [1512, 982], [1728, 1117]],
    ratios: [2],
    touch: 0,
  },
];

/** Timezones consistent with the en-US Accept-Language we send. */
const TIMEZONES = [
  "America/New_York", "America/Chicago", "America/Denver",
  "America/Los_Angeles", "America/Phoenix",
];

const pick = (a) => a[randomInt(a.length)];

const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer();
  srv.on("error", reject);
  srv.listen(0, "127.0.0.1", () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Injected before any page script runs, so the page's own fingerprinter sees
 * the spoofed environment. Must be installed via Page.addScriptToEvaluateOnNewDocument.
 */
function spoofScript(p) {
  const [w, h] = p.screen;
  return `(() => {
    const def = (o, k, v) => { try { Object.defineProperty(o, k, { get: () => v, configurable: true }); } catch {} };
    def(screen, 'width', ${w}); def(screen, 'height', ${h});
    def(screen, 'availWidth', ${w}); def(screen, 'availHeight', ${h - 40});
    def(screen, 'colorDepth', 24); def(screen, 'pixelDepth', 24);
    def(window, 'devicePixelRatio', ${p.ratio});
    def(navigator, 'platform', ${JSON.stringify(p.platform)});
    def(navigator, 'hardwareConcurrency', ${p.cores});
    def(navigator, 'deviceMemory', ${p.memory});
    def(navigator, 'maxTouchPoints', ${p.touch});
    // WebGL vendor/renderer: the fingerprinter reads these two parameters via
    // WEBGL_debug_renderer_info; without the override every account reports the
    // host's software renderer.
    const VENDOR = ${JSON.stringify(p.vendor)}, RENDERER = ${JSON.stringify(p.renderer)};
    for (const proto of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
      if (!proto) continue;
      const orig = proto.prototype.getParameter;
      proto.prototype.getParameter = function (n) {
        if (n === 37445) return VENDOR;   // UNMASKED_VENDOR_WEBGL
        if (n === 37446) return RENDERER; // UNMASKED_RENDERER_WEBGL
        return orig.call(this, n);
      };
    }
    // Timezone must agree with the en-US locale we advertise.
    const TZ = ${JSON.stringify(p.timezone)};
    const RO = Intl.DateTimeFormat.prototype.resolvedOptions;
    Intl.DateTimeFormat.prototype.resolvedOptions = function () {
      const o = RO.call(this); o.timeZone = TZ; return o;
    };

    // Per-device canvas noise.
    //
    // Headless + software rendering is deterministic: three separate runs
    // produced byte-identical output. Real users differ here (GPU, driver, font
    // rasterisation), so an identical canvas across accounts is a perfect batch
    // marker — the single most valuable trait to vary.
    //
    // The site hashes only toDataURL().slice(-64), i.e. the TAIL of the PNG
    // stream. Noise placed near the top of the image can be absorbed by deflate
    // block boundaries and leave that tail unchanged — measured, that yielded
    // only 3 distinct values out of 5 devices. So the offsets are written into
    // the LAST rows, where they are guaranteed to move the end of the
    // compressed stream.
    //
    // Still invisible (low bits only) and deterministic per device, so an
    // account reproduces its own id.
    const SEED = ${p.canvasSeed};
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (...a) {
      try {
        const ctx = this.getContext('2d');
        if (ctx && this.width > 8 && this.height > 4) {
          const rows = Math.min(3, this.height);
          const y0 = this.height - rows;
          const img = ctx.getImageData(0, y0, this.width, rows);
          const d = img.data;
          // Touch many pixels across the final rows, and vary the full byte
          // rather than a single bit, so the tail always shifts.
          for (let i = 0; i < d.length; i += 4) {
            const k = (i / 4) | 0;
            d[i] = (d[i] + ((SEED >> (k % 24)) & 3)) & 255;
            d[i + 3] = 255;
          }
          ctx.putImageData(img, 0, y0);
        }
      } catch {}
      return origToDataURL.apply(this, a);
    };
  })()`;
}

/** The site's own fingerprint computation, transcribed from its bundle. */
const COLLECT = `(async () => {
  const c = {};
  c.screenResolution = [screen.width, screen.height];
  c.colorDepth = screen.colorDepth;
  c.pixelRatio = devicePixelRatio;
  c.platform = navigator.platform;
  c.hardwareConcurrency = navigator.hardwareConcurrency;
  c.deviceMemory = navigator.deviceMemory;
  c.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const cv = document.createElement('canvas'); cv.width = 280; cv.height = 60;
    const x = cv.getContext('2d');
    x.textBaseline = 'top'; x.font = '14px Arial';
    x.fillStyle = '#f60'; x.fillRect(0, 0, 100, 20);
    x.fillStyle = '#069'; x.fillText('fingerprint', 2, 15);
    c.canvas = cv.toDataURL().slice(-64);
  } catch { c.canvas = null; }
  try {
    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl') || cv.getContext('experimental-webgl');
    const e = gl.getExtension('WEBGL_debug_renderer_info');
    const v = e ? gl.getParameter(e.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    const r = e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    c.webgl = v + '~' + r;
  } catch { c.webgl = null; }
  try {
    const names = ['Arial','Calibri','Cambria','Consolas','Georgia','Segoe UI','Tahoma','Verdana','Helvetica Neue','Menlo','Monaco','Optima'];
    const cv = document.createElement('canvas'); const x = cv.getContext('2d');
    const wOf = (f) => { x.font = '72px ' + f + ', monospace'; return x.measureText('mmmmmmmmmmlli').width; };
    const mono = wOf('monospace');
    c.fonts = names.filter(f => wOf(f) !== mono).join(',');
  } catch { c.fonts = null; }
  c.maxTouchPoints = navigator.maxTouchPoints;

  const stable = {
    screenResolution: c.screenResolution, colorDepth: c.colorDepth,
    pixelRatio: c.pixelRatio, platform: c.platform,
    hardwareConcurrency: c.hardwareConcurrency, deviceMemory: c.deviceMemory,
    timezone: c.timezone, canvas: c.canvas, webgl: c.webgl,
    fonts: c.fonts, maxTouchPoints: c.maxTouchPoints,
  };
  const buf = new TextEncoder().encode(JSON.stringify(stable));
  const dg = await crypto.subtle.digest('SHA-256', buf);
  const hex = Array.from(new Uint8Array(dg)).map(b => b.toString(16).padStart(2, '0')).join('');
  return JSON.stringify({ visitorId: hex.slice(0, 20), components: stable, userAgent: navigator.userAgent });
})()`;

/**
 * Compute one genuine fingerprint in a real browser.
 *
 * @param {object} [opts]
 * @param {string} [opts.origin]      page to evaluate on (needs https for crypto.subtle)
 * @param {boolean} [opts.headless]
 * @param {string} [opts.browserPath]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{visitorId, components, userAgent, secChUa, secChUaPlatform}|null>}
 */
export async function computeRealFingerprint({
  origin = "https://workspace.context.ai",
  headless = true,
  browserPath = "",
  timeoutMs = 60_000,
} = {}) {
  const exe = findBrowser(browserPath);
  if (!exe) return null;

  const prof = pick(PROFILES);
  const [sw, sh] = pick(prof.screens);
  const p = {
    platform: prof.platform,
    vendor: prof.vendor,
    renderer: pick(prof.renderers),
    screen: [sw, sh],
    ratio: pick(prof.ratios),
    cores: pick([4, 8, 12, 16]),
    memory: pick([4, 8, 16]),
    timezone: pick(TIMEZONES),
    touch: prof.touch,
    // Drives the per-device canvas offset; see spoofScript.
    canvasSeed: randomInt(1, 2 ** 30),
  };

  const chromeMajor = 149 + randomInt(4);
  const uaOs = prof.platform === "MacIntel"
    ? "Macintosh; Intel Mac OS X 10_15_7"
    : "Windows NT 10.0; Win64; x64";
  const userAgent =
    `Mozilla/5.0 (${uaOs}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
    `Chrome/${chromeMajor}.0.0.0 Safari/537.36`;

  const port = await freePort();
  const profileDir = mkdtempSync(join(tmpdir(), "ctx-fp-"));
  const child = spawn(exe, [
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run", "--no-default-browser-check",
    `--user-agent=${userAgent}`,
    // Match the spoofed screen so window.outerWidth etc. stay plausible.
    `--window-size=${sw},${sh}`,
    "about:blank",
  ], { stdio: "ignore" });

  let ws = null;
  const t0 = Date.now();
  try {
    let version = null;
    for (let i = 0; i < 60 && !version; i++) {
      if (Date.now() - t0 > timeoutMs) break;
      if (child.exitCode !== null) throw new Error(`浏览器退出 code ${child.exitCode}`);
      try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); }
      catch { await sleep(250); }
    }
    if (!version) throw new Error("浏览器调试端口未就绪");

    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = list.find((t) => t.type === "page");
    if (!page?.webSocketDebuggerUrl) throw new Error("未找到页面目标");

    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP 连接失败")); });
    let id = 0; const pend = new Map();
    ws.onmessage = (m) => {
      const x = JSON.parse(m.data);
      if (x.id && pend.has(x.id)) { pend.get(x.id)(x); pend.delete(x.id); }
    };
    const send = (method, params = {}) => new Promise((r) => {
      const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params }));
    });

    await send("Page.enable");
    await send("Runtime.enable");
    // Install the spoof BEFORE navigation so page scripts never observe the
    // real values.
    await send("Page.addScriptToEvaluateOnNewDocument", { source: spoofScript(p) });
    await send("Page.navigate", { url: `${origin}/sign-up` });
    await sleep(3500);

    const r = await send("Runtime.evaluate", {
      expression: COLLECT, awaitPromise: true, returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(`采集失败: ${r.result.exceptionDetails.text ?? "unknown"}`);
    }
    const raw = r.result?.result?.value;
    const out = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!out?.visitorId) throw new Error("未取得 visitorId");

    log.debug("已生成真实指纹", { visitorId: out.visitorId, ms: Date.now() - t0 });
    return {
      visitorId: out.visitorId,
      components: out.components,
      userAgent: out.userAgent || userAgent,
      secChUa:
        `"Not=A?Brand";v="99", "Google Chrome";v="${chromeMajor}", ` +
        `"Chromium";v="${chromeMajor}"`,
      secChUaPlatform: prof.platform === "MacIntel" ? '"macOS"' : '"Windows"',
    };
  } finally {
    try { ws?.close(); } catch { /* already closed */ }
    try { child.kill(); } catch { /* already gone */ }
    // Deleting immediately after kill() silently fails: Chrome's child
    // processes still hold the directory open, and `force: true` swallows the
    // error. Measured 769 orphaned ctx-fp-* profiles in temp before this.
    await removeProfile(profileDir, child);
  }
}

/**
 * Delete a browser profile once the process has actually released it.
 *
 * kill() only signals. Waiting for exit, then retrying the delete, is what
 * makes it stick on Windows.
 */
async function removeProfile(dir, child) {
  for (let i = 0; i < 20 && child.exitCode === null; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
  }
}

/**
 * Reclaim profiles left by processes that died without cleanup.
 *
 * A hard kill (Ctrl-C, crash) skips the finally block entirely, so these
 * accumulate. Only touches directories older than maxAgeMs so a concurrently
 * running solve is never disturbed.
 */
export function sweepStaleProfiles(prefix = "ctx-", maxAgeMs = 3_600_000) {
  let removed = 0;
  const root = tmpdir();
  let names = [];
  try { names = readdirSync(root); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(root, name);
    try {
      const st = statSync(path);
      if (!st.isDirectory() || Date.now() - st.mtimeMs < maxAgeMs) continue;
      rmSync(path, { recursive: true, force: true });
      if (!existsSync(path)) removed++;
    } catch { /* in use or already gone */ }
  }
  return removed;
}

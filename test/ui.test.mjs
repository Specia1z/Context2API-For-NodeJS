/**
 * UI bundle tests.
 *
 * The console is compiled ahead of time and inlined as a string, so the usual
 * failure mode is silent: a broken build still imports fine and still serves a
 * 200, you just get a blank page. These assert the bundle is real, parses, and
 * is actually wired to the endpoints it needs.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { existsSync } from "node:fs";
import { ADMIN_HTML } from "../src/ui/bundle.mjs";

/**
 * Extract the inlined application script.
 *
 * The document now carries two inline scripts: a tiny theme bootstrap in
 * <head> that sets the `dark` class before first paint, and the app bundle
 * emitted by vite-plugin-singlefile. Taking the first match would grab the
 * ~900-byte bootstrap, so pick the largest — the app bundle is three orders of
 * magnitude bigger and that gap will not close.
 */
function bundleScript() {
  const all = [...ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(all.length, "no inline <script> found — did the singlefile plugin run?");
  return all.reduce((a, b) => (b.length > a.length ? b : a));
}

describe("ui bundle", () => {
  test("is a complete HTML document with a mount point", () => {
    assert.match(ADMIN_HTML, /^<!doctype html>/i);
    assert.match(ADMIN_HTML, /id="root"/);
    assert.ok(ADMIN_HTML.length > 100_000, `suspiciously small bundle: ${ADMIN_HTML.length} bytes`);
  });

  /**
   * The generator escapes backticks and ${...} to survive being embedded in a
   * template literal. A mistake there yields a file that imports but contains
   * mangled JS — this catches it at build time instead of in the browser.
   */
  test("the inlined script is syntactically valid JavaScript", () => {
    const js = bundleScript();
    assert.doesNotThrow(() => new Function(js), "bundle does not parse");
    assert.ok(js.length > 50_000, `script too small: ${js.length} bytes`);
  });

  test("CSS is inlined (no external asset requests)", () => {
    assert.match(ADMIN_HTML, /<style/);
    // A leftover <link rel=stylesheet> would 404 — nothing serves /assets.
    assert.ok(
      !/<link[^>]+rel=["']?stylesheet/i.test(ADMIN_HTML),
      "found an external stylesheet link; it would 404 at runtime",
    );
    assert.ok(!/src=["']\/assets\//.test(ADMIN_HTML), "found an external script reference");
  });

  test("contains the application code, not just the React runtime", () => {
    const js = bundleScript();
    for (const marker of ["Context2API", "自动补号", "代理池"]) {
      assert.ok(js.includes(marker), `missing app marker: ${marker}`);
    }
  });

  /** Every endpoint the console calls must exist on the server. */
  test("references only endpoints the backend serves", () => {
    const js = bundleScript();
    const referenced = [...js.matchAll(/["'`](\/(?:api|v1|health)[a-z0-9/_-]*)/gi)]
      .map((m) => m[1])
      .filter((p) => !p.includes("${"));
    const known = [
      "/api/health", "/api/login", "/api/stats", "/api/accounts", "/api/keys",
      "/api/usage", "/api/register", "/api/proxies", "/api/autofill", "/api/cache",
      "/api/settings",
      "/api/credits", "/health", "/v1/usage", "/v1/models", "/v1/chat/completions",
    ];
    const unknown = [...new Set(referenced)].filter(
      (p) => !known.some((k) => p === k || p.startsWith(k + "/") || p.startsWith(k + "?")),
    );
    assert.deepEqual(unknown, [], `UI calls endpoints the server does not serve: ${unknown}`);
  });
});

describe("console route", () => {
  let srv, base;

  before(async () => {
    // Mirrors how server.mjs mounts it: unauthenticated shell, gated data.
    const app = express();
    const send = (_req, res) => res.type("html").send(ADMIN_HTML);
    app.get("/admin", send);
    app.get("/", send);
    app.use((_req, res) => res.status(404).json({ error: "not_found" }));
    srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    base = `http://127.0.0.1:${srv.address().port}`;
  });

  after(() => srv?.close());

  /**
   * Served WITHOUT auth on purpose: a browser navigating to /admin cannot send
   * an Authorization header, so gating the HTML makes the console unreachable
   * the moment RELAY_API_KEY is set. The shell is inert; all data is gated.
   */
  test("serves the console at /admin and /", async () => {
    for (const path of ["/admin", "/"]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      assert.ok((await res.text()).includes('id="root"'));
    }
  });

  test("unknown paths still 404", async () => {
    assert.equal((await fetch(base + "/nope")).status, 404);
  });
});

describe("shadcn/ui integration", () => {
  /**
   * Regression: the switch thumb was hand-positioned with a hardcoded
   * `translate-x-4.5` chosen by string concatenation. Tailwind's scanner never
   * saw the composed class, emitted no rule, and the knob rendered outside its
   * track.
   *
   * The real shadcn/Radix Switch positions the thumb relative to its OWN width
   * (`translate-x-[calc(100%-2px)]`), so it cannot drift out of the track
   * regardless of the track size. Tailwind normalises that to
   * `calc(100% - 2px)` in the emitted CSS.
   */
  test("switch thumb positioning CSS is actually emitted", () => {
    const css = ADMIN_HTML.match(/<style[^>]*>([\s\S]*?)<\/style>/g)?.join("") ?? "";
    assert.ok(css.length > 10_000, "stylesheet looks empty");
    assert.ok(
      css.includes("calc(100% - 2px)"),
      "the Radix switch thumb rule is missing — the knob will render mispositioned",
    );
    assert.ok(
      !ADMIN_HTML.includes("translate-x-4.5"),
      "hand-rolled switch positioning is back",
    );
  });

  test("ships the Radix-backed components, not hand-rolled divs", () => {
    // `data-slot` is shadcn's marker on every generated component. Minification
    // strips the quotes around the values, so match the bare names.
    assert.ok(ADMIN_HTML.includes("data-slot"), "no shadcn data-slot markers found");
    for (const slot of ["switch-thumb", "dialog-content", "card", "badge"]) {
      assert.ok(ADMIN_HTML.includes(slot), `missing shadcn component: ${slot}`);
    }
    // Radix drives state through data attributes rather than conditional
    // classnames — its absence would mean the primitives were replaced again.
    assert.ok(
      ADMIN_HTML.includes("data-state") || ADMIN_HTML.includes("data-[state"),
      "no Radix data-state wiring in the bundle",
    );
  });

  test("theme tokens the components depend on are defined", () => {
    const css = ADMIN_HTML.match(/<style[^>]*>([\s\S]*?)<\/style>/g)?.join("") ?? "";
    // A missing token renders as transparent/black rather than throwing, so
    // this is checked explicitly.
    for (const token of ["--background", "--foreground", "--primary", "--ring", "--border"]) {
      assert.ok(css.includes(token), `theme token ${token} is not defined`);
    }
  });

  /**
   * Both palettes must ship. Only :root would leave dark mode falling back to
   * light colours — the class would toggle and nothing would change.
   */
  test("defines a distinct dark palette, not just :root", () => {
    const css = ADMIN_HTML.match(/<style[^>]*>([\s\S]*?)<\/style>/g)?.join("") ?? "";
    const dark = /\.dark\s*\{[^}]*--background:\s*([^;]+);/.exec(css);
    assert.ok(dark, ".dark block does not define --background");
    const root = /:root\s*\{[^}]*--background:\s*([^;]+);/.exec(css);
    assert.ok(root, ":root does not define --background");
    assert.notEqual(
      dark[1].trim(),
      root[1].trim(),
      "light and dark --background are identical — the theme switch would be a no-op",
    );
  });

  /**
   * The theme bootstrap runs before React mounts and is what prevents a
   * light-mode flash. It lives in index.html rather than the bundle, so a
   * build that dropped <head> scripts would silently reintroduce the flash.
   */
  test("theme bootstrap runs before paint", () => {
    const scripts = [...ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    const boot = scripts.find((s) => s.includes("c2a.theme"));
    assert.ok(boot, "no pre-paint theme script found");
    assert.ok(
      ADMIN_HTML.indexOf(boot) < ADMIN_HTML.indexOf('id="root"'),
      "theme script must precede the mount point or the page paints unthemed first",
    );
    assert.doesNotThrow(() => new Function(boot), "theme bootstrap does not parse");
  });
});

describe("error rendering", () => {
  /**
   * Regression: the console showed a literal "[object Object]" on the login
   * screen. Two error shapes are in play and they disagree —
   *   pool  → {"error": "text"}
   *   relay → {"error": {"message": "...", "type": "..."}}
   * The client passed the object straight into `new Error()`, so the user saw
   * "[object Object]" at exactly the moment they needed the reason.
   */
  test("bundle contains the error-coercion fallback", () => {
    const js = bundleScript();
    assert.ok(js.includes("请求失败"), "errorText fallback missing from bundle");
  });

  test("never renders [object Object] for any server error shape", () => {
    // Mirrors the shipped errorText implementation.
    const errorText = (raw, status) => {
      if (typeof raw === "string" && raw.trim()) return raw;
      if (raw && typeof raw === "object") {
        const nested = raw.error ?? raw;
        if (typeof nested === "string" && nested.trim()) return nested;
        if (nested && typeof nested === "object") {
          const msg = nested.message ?? nested.detail ?? nested.reason;
          if (typeof msg === "string" && msg.trim()) {
            return nested.type && nested.type !== "error" ? `${msg} (${nested.type})` : msg;
          }
        }
        try {
          const j = JSON.stringify(raw);
          if (j && j !== "{}") return j.slice(0, 200);
        } catch { /* fall through */ }
      }
      return status ? `请求失败 (HTTP ${status})` : "请求失败";
    };

    const shapes = [
      { type: "error", error: { type: "not_found", message: "Unknown endpoint: GET /api/health" } },
      { error: { message: "messages array is required", type: "invalid_request_error", code: 400 } },
      { error: "invalid or missing API token" },
      "plain text",
      {},
      null,
      undefined,
    ];
    for (const shape of shapes) {
      const out = errorText(shape?.error ?? shape, 404);
      assert.equal(typeof out, "string", `not a string for ${JSON.stringify(shape)}`);
      assert.ok(out.length > 0);
      assert.ok(!out.includes("[object"), `leaked [object Object] for ${JSON.stringify(shape)}`);
    }
  });
});

describe("build wiring", () => {
  test("the generator script exists and the bundle is generated", () => {
    assert.ok(existsSync("scripts/build-ui.mjs"), "missing scripts/build-ui.mjs");
    assert.ok(existsSync("src/ui/bundle.mjs"), "missing generated bundle — run: npm run build:ui");
    assert.match(ADMIN_HTML, /Context2API/);
  });
});

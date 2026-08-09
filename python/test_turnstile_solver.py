"""
Mock tests for turnstile_solver.

The mock replaces CLOUDFLARE, not the solver. The solver runs its real code
path — real Chrome, real CDP, real Fetch interception, real page evaluation —
while the Turnstile script is swapped for a stand-in. That is deliberate:
stubbing the CDP layer would leave every behaviour that actually broke in
production untested, because all of them live exactly there.

The stand-in is delivered through the solver's own `extra_routes` interception
rather than a local HTTP server. A first attempt used a real server on
127.0.0.1 and every solve failed with "Turnstile 脚本未加载" and zero requests
received: the page runs on an https origin, so Chrome blocked the plain-http
script as mixed content. Serving it through CDP keeps the page https-only and
avoids testing a browser configured with --allow-running-insecure-content,
which production never uses.

Verified here:
  · a token comes back, and the site key really reaches turnstile.render
  · each solve() renders a fresh widget and yields a DISTINCT token
  · Chrome is launched with a UA that does not say HeadlessChrome
  · a session survives several solves (the production failure was the second)
  · the widget page is served from the target ORIGIN, not localhost
  · close() kills the process and removes the temp profile
  · concurrent sessions get distinct debug ports
  · a refused challenge raises CaptchaError instead of hanging

Run:  python python/test_turnstile_solver.py
"""

from __future__ import annotations

import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from turnstile_solver import (  # noqa: E402
    CaptchaError, CaptchaSession, SOLVER_PATH, find_browser, _free_port,
)

HAS_BROWSER = bool(find_browser(""))

TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js*"

# Stands in for Cloudflare's api.js. Mints a unique token per render so the
# "distinct tokens" assertion is meaningful, and answers asynchronously like the
# real widget — a synchronous callback would let a broken await path pass.
FAKE_TURNSTILE_JS = """
(function () {
  var n = 0;
  window.__renders = 0;
  window.turnstile = {
    render: function (host, opts) {
      n += 1;
      window.__renders = n;
      var id = 'w' + n;
      setTimeout(function () {
        if (!opts || !opts.sitekey) {
          opts && opts['error-callback'] && opts['error-callback']('missing-sitekey');
          return;
        }
        if (opts.sitekey === '0xFAIL') {
          opts['error-callback']('400020');
          return;
        }
        opts.callback('MOCK.' + opts.sitekey + '.' + n + '.' +
                      Math.random().toString(36).slice(2, 10));
      }, 120);
      return id;
    },
    reset: function () {},
    remove: function () {},
  };
})();
"""

ROUTES = {TURNSTILE_URL: ("application/javascript", FAKE_TURNSTILE_JS)}


def session(**kw) -> CaptchaSession:
    kw.setdefault("site_key", "0x4AAAAAAEK81_bky6MwoH4U")
    kw.setdefault("timeout", 30)
    kw.setdefault("headless", True)
    kw["extra_routes"] = ROUTES
    return CaptchaSession(**kw)


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAS_BROWSER, "本机无浏览器")
class TestSolver(unittest.TestCase):

    def test_solve_returns_token_with_site_key(self):
        async def go():
            s = session()
            try:
                return await s.solve()
            finally:
                await s.close()

        tok = run(go())
        self.assertTrue(tok.startswith("MOCK."), f"意外的令牌: {tok[:40]}")
        # Passing the wrong key would still yield a token from real Cloudflare,
        # so assert the key actually reached render().
        self.assertIn("0x4AAAAAAEK81_bky6MwoH4U", tok)

    def test_launch_ua_hides_headless(self):
        """UA must not say HeadlessChrome — measured 0/6 vs 6/6 otherwise."""
        async def go():
            s = session()
            try:
                await s.solve()
                r = await s._cdp.send(
                    "Runtime.evaluate",
                    {"expression": "navigator.userAgent", "returnByValue": True},
                )
                return r["result"]["result"]["value"]
            finally:
                await s.close()

        ua = run(go())
        self.assertNotIn("HeadlessChrome", ua, f"UA 暴露无头: {ua}")
        self.assertIn("Chrome/", ua)

    def test_multiple_solves_render_fresh_widgets(self):
        """The production failure was the SECOND solve, so cover three."""
        async def go():
            s = session()
            try:
                toks = [await s.solve() for _ in range(3)]
                r = await s._cdp.send(
                    "Runtime.evaluate",
                    {"expression": "window.__renders", "returnByValue": True},
                )
                return toks, r["result"]["result"]["value"]
            finally:
                await s.close()

        toks, renders = run(go())
        self.assertEqual(len(set(toks)), 3, f"令牌重复: {toks}")
        # Reusing one container returns the cached token; a fresh render per call
        # is what makes them distinct.
        self.assertEqual(renders, 3, "每次求解都应重新 render")
        self.assertEqual(len(toks), 3)

    def test_page_runs_on_target_origin(self):
        """Site keys are origin-bound; a localhost-rendered widget is rejected."""
        async def go():
            s = session()
            try:
                await s.open()
                r = await s._cdp.send(
                    "Runtime.evaluate",
                    {"expression": "location.href", "returnByValue": True},
                )
                return r["result"]["result"]["value"]
            finally:
                await s.close()

        href = run(go())
        self.assertTrue(
            href.startswith("https://workspace.context.ai"),
            f"页面未运行在目标源上: {href}",
        )
        self.assertIn(SOLVER_PATH, href)

    def test_close_releases_process_and_profile(self):
        async def go():
            s = session()
            await s.open()
            proc, profile = s._proc, s._profile
            self.assertIsNotNone(proc)
            self.assertTrue(os.path.isdir(profile))
            await s.close()
            # Leaking a Chrome per account would exhaust the host in a batch.
            self.assertIsNone(s._proc)
            self.assertIsNone(s._cdp)
            await asyncio.sleep(0.8)
            self.assertIsNotNone(proc.poll(), "浏览器进程未退出")
            self.assertFalse(os.path.isdir(profile), "临时 profile 未清理")

        run(go())

    def test_widget_error_becomes_captcha_error(self):
        """A refused challenge must surface as CaptchaError, not hang."""
        async def go():
            s = session(site_key="0xFAIL", timeout=15)
            try:
                await s.solve()
                return None
            except CaptchaError as e:
                return str(e)
            finally:
                await s.close()

        msg = run(go())
        self.assertIsNotNone(msg, "本应抛出 CaptchaError")
        self.assertIn("400020", msg)

    def test_no_external_requests(self):
        """The mock must not reach Cloudflare, and must not register anything.

        Asserted rather than assumed: the stand-in script is delivered through
        CDP interception, so a regression that stopped intercepting would
        silently start hitting the real Cloudflare — and burning real solves —
        while every other test still passed.
        """
        async def go():
            s = session()
            try:
                await s.open()
                await s._cdp.send("Network.enable")
                await s.solve()
                await asyncio.sleep(0.4)
                urls = [
                    ev["params"]["request"]["url"]
                    for ev in s._cdp.events
                    if ev.get("method") == "Network.requestWillBeSent"
                ]
                return [u for u in urls if not u.startswith("data:")]
            finally:
                await s.close()

        urls = run(go())
        for u in urls:
            self.assertNotIn("challenges.cloudflare.com", u, f"访问了真实 Cloudflare: {u}")
            self.assertNotIn("/api/auth/", u, f"发起了注册/登录请求: {u}")

    def test_context_manager_closes(self):
        async def go():
            async with session() as s:
                tok = await s.solve()
                proc = s._proc
            return tok, proc

        tok, proc = run(go())
        self.assertTrue(tok.startswith("MOCK."))
        self.assertIsNotNone(proc.poll(), "退出上下文后浏览器未关闭")


class TestNoBrowserNeeded(unittest.TestCase):
    """Checks that do not launch Chrome."""

    def test_concurrent_ports_are_distinct(self):
        """A clock-derived port made concurrent solves collide silently."""
        self.assertEqual(len({_free_port() for _ in range(40)}), 40)

    def test_missing_site_key_rejected(self):
        with self.assertRaises(CaptchaError):
            CaptchaSession(site_key="")

    def test_widget_html_embeds_key_and_renders_per_call(self):
        import turnstile_solver as mod
        html = mod._widget_html("0xABC")
        self.assertIn("0xABC", html)
        self.assertIn("createElement('div')", html)
        self.assertIn("window.__solve", html)

    def test_find_browser_rejects_bad_path(self):
        self.assertIsNone(find_browser("Z:\\nope\\chrome.exe"))

    def test_missing_browser_reports_clearly(self):
        async def go():
            s = CaptchaSession(site_key="0xK", browser_path="Z:\\no\\such.exe")
            try:
                await s.open()
                return None
            except CaptchaError as e:
                return str(e)
            finally:
                await s.close()

        msg = run(go())
        self.assertIsNotNone(msg)
        self.assertIn("浏览器", msg)


if __name__ == "__main__":
    unittest.main(verbosity=2)

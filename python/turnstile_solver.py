"""
Cloudflare Turnstile solver — Python port of src/pool/captcha-session.mjs.

Behaviour is deliberately identical to the Node implementation, including the
details that were only found by measurement:

  · The site key is bound to the target origin, so a widget rendered on
    localhost is rejected. We navigate to a path on the REAL origin and answer
    that one request ourselves via CDP Fetch.fulfillRequest. No traffic to that
    path reaches the upstream.

  · The UA must be set as a LAUNCH FLAG. Headless Chrome advertises
    "HeadlessChrome/…", which Cloudflare refuses outright. Overriding it after
    launch through CDP does change navigator.userAgent AND the outgoing header,
    yet Turnstile still withholds the token — measured 0/6 that way versus 6/6
    with the flag, apparently because Chrome fixes the Sec-CH-UA client hints at
    startup. The UA is probed from the installed browser rather than pinned, so
    it tracks whatever Chrome is actually present.

  · Tokens are single-use: replaying one yields
    403 {"code":"VERIFICATION_FAILED"}. A registration therefore needs two, and
    solving the second in a NEW browser reliably timed out (~120s, roughly 9s
    after the first succeeded). Keeping ONE browser open and rendering a fresh
    widget per call gave 3.7s then 2.7s — the profile already holds
    Cloudflare's clearance state. Hence the session object rather than a
    one-shot function.

  · Debug ports come from the OS. A clock-derived port made concurrent solves
    collide: Chrome does not fail loudly on a taken debugging port, the losers
    just never expose a debugger and hang until timeout.

Requires: websockets, httpx  (both already present in this environment)

Usage:
    async with CaptchaSession(site_key="0x4AAA...") as s:
        token_a = await s.solve()
        token_b = await s.solve()   # distinct, single-use
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any, Optional

import httpx
import websockets

# Path on the target origin that we hijack. Must not collide with a real route.
SOLVER_PATH = "/__captcha_solver"

DEFAULT_ORIGIN = "https://workspace.context.ai"

BROWSER_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/lib/chromium/chromium",
    "/usr/lib/chromium-browser/chromium-browser",
    "/opt/google/chrome/chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]

# Flags needed on Linux servers and in containers.
#
# --no-sandbox: Chrome's sandbox needs privileges that a container (or running
#   as root) does not have, and without this it exits immediately. Safe here
#   because the only page we ever load is our own widget shell.
# --disable-dev-shm-usage: Docker defaults /dev/shm to 64MB; Chrome uses it for
#   shared memory and crashes partway through rendering. This moves that to
#   /tmp instead, which is the standard workaround.
# The rest trims background work that a solver never needs.
LINUX_SERVER_FLAGS = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
]


def _platform_flags() -> list[str]:
    """Extra flags for the current OS.

    Applied on Linux only: --no-sandbox on Windows/macOS buys nothing and
    weakens the browser for no reason.
    """
    if sys.platform.startswith("linux"):
        return list(LINUX_SERVER_FLAGS)
    return []

# Fallback only. The real UA is probed at launch; a pinned version drifts behind
# the installed browser and a UA that disagrees with the binary is its own tell.
FALLBACK_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36"
)


class CaptchaError(Exception):
    """Solving failed. Message is safe to surface to an operator."""


def sweep_stale_profiles(prefix: str = "ctx-", max_age_seconds: float = 3600.0) -> int:
    """Delete leftover temp profiles from processes that died without cleanup.

    close() removes its own profile, but a hard kill (Ctrl-C, OOM, SIGKILL)
    skips that path entirely — a test run left 51 orphaned directories behind,
    each holding a browser profile. Called at service start so they do not
    accumulate indefinitely.

    Only touches directories older than max_age_seconds, so a concurrently
    running solver's profile is never removed.
    """
    root = tempfile.gettempdir()
    removed = 0
    now = time.time()
    try:
        entries = os.listdir(root)
    except OSError:
        return 0
    for name in entries:
        if not name.startswith(prefix):
            continue
        path = os.path.join(root, name)
        if not os.path.isdir(path):
            continue
        try:
            if now - os.path.getmtime(path) < max_age_seconds:
                continue
        except OSError:
            continue
        shutil.rmtree(path, ignore_errors=True)
        if not os.path.isdir(path):
            removed += 1
    return removed


def find_browser(explicit: str = "") -> Optional[str]:
    if explicit:
        return explicit if os.path.exists(explicit) else None
    for p in BROWSER_CANDIDATES:
        if os.path.exists(p):
            return p
    # PATH fallback: distro packages and snap installs are not always at the
    # paths above.
    for name in ("google-chrome", "google-chrome-stable", "chromium",
                 "chromium-browser", "chrome"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _free_port() -> int:
    """Ask the OS for a free port, then release it.

    A derived port (e.g. base + now() % 700) collides hard under concurrency:
    every solve entering the same millisecond computes the SAME port, and only
    one of the browsers gets a working debugger.
    """
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _widget_html(site_key: str) -> str:
    """Page exposing __solve(), which renders a FRESH widget per call.

    Re-rendering into the same container hands back the cached token, which is
    useless — the second request needs one that has not been verified yet.
    """
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8">
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>body{{font:13px system-ui;margin:0;padding:16px}}</style>
</head><body>
<div id="s">solving…</div>
<script>
window.__solve = (timeoutMs) => new Promise((res, rej) => {{
  const host = document.createElement('div');
  document.body.appendChild(host);
  try {{
    turnstile.render(host, {{
      sitekey: {json.dumps(site_key)},
      callback: (t) => res(t),
      'error-callback': (e) => rej(new Error('turnstile: ' + e)),
    }});
  }} catch (e) {{ rej(e); return; }}
  setTimeout(() => rej(new Error('timeout')), timeoutMs);
}});
</script></body></html>"""


class _Cdp:
    """Minimal CDP client: request/response plus buffered events."""

    def __init__(self, ws: Any) -> None:
        self._ws = ws
        self._id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self.events: list[dict] = []
        self._reader = asyncio.create_task(self._read())

    async def _read(self) -> None:
        try:
            async for raw in self._ws:
                msg = json.loads(raw)
                mid = msg.get("id")
                if mid is not None and mid in self._pending:
                    fut = self._pending.pop(mid)
                    if not fut.done():
                        fut.set_result(msg)
                elif msg.get("method"):
                    self.events.append(msg)
        except Exception:
            # Socket closed while we were waiting — callers surface the timeout.
            pass

    async def send(self, method: str, params: Optional[dict] = None) -> dict:
        self._id += 1
        mid = self._id
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[mid] = fut
        await self._ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        return await fut

    async def close(self) -> None:
        self._reader.cancel()
        try:
            await self._ws.close()
        except Exception:
            pass


# Probed UA per executable. Launching a throwaway browser costs ~2s, and a
# mid-run Chrome upgrade is not worth re-probing for.
_ua_cache: dict[str, str] = {}


async def _headless_ua(exe: str, *, timeout: float = 20.0) -> str:
    """Installed browser's UA with "HeadlessChrome" replaced by "Chrome".

    `chrome --version` writes nothing usable to stdout on Windows, so the value
    comes from a short-lived instance's /json/version.
    """
    if exe in _ua_cache:
        return _ua_cache[exe]

    port = _free_port()
    profile = tempfile.mkdtemp(prefix="ctx-ua-")
    proc = subprocess.Popen(
        [exe, "--headless=new", f"--remote-debugging-port={port}",
         f"--user-data-dir={profile}", "--no-first-run",
         "--no-default-browser-check", *_platform_flags(), "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + timeout
        async with httpx.AsyncClient() as client:
            while time.monotonic() < deadline:
                try:
                    r = await client.get(f"http://127.0.0.1:{port}/json/version", timeout=2)
                    ua = (r.json().get("User-Agent") or "").replace("HeadlessChrome", "Chrome")
                    if ua:
                        _ua_cache[exe] = ua
                        return ua
                    break
                except Exception:
                    await asyncio.sleep(0.25)
    finally:
        proc.kill()
        shutil.rmtree(profile, ignore_errors=True)

    _ua_cache[exe] = FALLBACK_UA
    return FALLBACK_UA


class CaptchaSession:
    """A browser kept open across several solves.

    Not a one-shot helper on purpose: see the module docstring for why the
    second solve fails in a fresh browser.
    """

    def __init__(
        self,
        *,
        site_key: str,
        origin: str = DEFAULT_ORIGIN,
        headless: bool = True,
        browser_path: str = "",
        timeout: float = 90.0,
        extra_routes: Optional[dict[str, tuple[str, str]]] = None,
    ) -> None:
        """
        extra_routes: {url_pattern: (content_type, body)} served locally via CDP
            instead of hitting the network. Tests use this to stand in for
            challenges.cloudflare.com — serving it over plain http would be
            blocked as mixed content on the https origin, and relaxing that with
            --allow-running-insecure-content would mean testing a browser
            configuration production never runs.
        """
        if not site_key:
            raise CaptchaError("缺少 site key")
        self.site_key = site_key
        self.origin = origin.rstrip("/")
        self.headless = headless
        self.browser_path = browser_path
        self.timeout = timeout
        self.extra_routes = extra_routes or {}
        self._proc: Optional[subprocess.Popen] = None
        self._cdp: Optional[_Cdp] = None
        self._profile: Optional[str] = None
        self.solves = 0
        self.last_solve_seconds = 0.0

    async def __aenter__(self) -> "CaptchaSession":
        await self.open()
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def open(self) -> None:
        if self._cdp is not None:
            return

        exe = find_browser(self.browser_path)
        if not exe:
            raise CaptchaError("未找到可用浏览器（Chrome / Edge / Chromium）")

        ua = await _headless_ua(exe)
        port = _free_port()
        self._profile = tempfile.mkdtemp(prefix="ctx-cs-")
        target = self.origin + SOLVER_PATH

        args = [exe]
        if self.headless:
            # UA as a launch flag — a CDP override does not satisfy Turnstile.
            args += ["--headless=new", "--disable-gpu", f"--user-agent={ua}"]
        args += [
            f"--remote-debugging-port={port}",
            f"--user-data-dir={self._profile}",
            "--no-first-run", "--no-default-browser-check",
            "--window-size=420,300",
            # Sandbox / shm workarounds on Linux; empty elsewhere.
            *_platform_flags(),
            "about:blank",
        ]
        self._proc = subprocess.Popen(
            args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )

        ws_url = await self._await_debugger(port)
        ws = await websockets.connect(ws_url, max_size=None)
        self._cdp = _Cdp(ws)

        await self._cdp.send("Page.enable")
        await self._cdp.send("Runtime.enable")
        patterns = [{"urlPattern": target, "requestStage": "Request"}]
        for pattern in self.extra_routes:
            patterns.append({"urlPattern": pattern, "requestStage": "Request"})
        await self._cdp.send("Fetch.enable", {"patterns": patterns})

        nav = asyncio.create_task(self._cdp.send("Page.navigate", {"url": target}))
        await self._serve_intercepted(target)
        await nav
        await self._await_turnstile()

    async def _await_debugger(self, port: int) -> str:
        deadline = time.monotonic() + self.timeout
        async with httpx.AsyncClient() as client:
            while time.monotonic() < deadline:
                if self._proc is not None and self._proc.poll() is not None:
                    raise CaptchaError(f"浏览器退出 code {self._proc.returncode}")
                try:
                    r = await client.get(f"http://127.0.0.1:{port}/json/list", timeout=2)
                    for t in r.json():
                        if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                            return t["webSocketDebuggerUrl"]
                except Exception:
                    pass
                await asyncio.sleep(0.25)
        raise CaptchaError(f"浏览器调试端口未就绪（:{port}）")

    async def _serve_intercepted(self, target: str) -> None:
        """Answer intercepted requests: the solver page, plus any extra_routes.

        Runs until the widget page has been served AND every extra route has
        been answered at least once, so a test's stand-in script is guaranteed
        to have loaded before solve() is attempted.
        """
        assert self._cdp is not None
        page_body = base64.b64encode(_widget_html(self.site_key).encode()).decode()
        pending_extra = set(self.extra_routes)
        page_done = False

        deadline = time.monotonic() + self.timeout
        while time.monotonic() < deadline:
            for ev in list(self._cdp.events):
                if ev.get("method") != "Fetch.requestPaused":
                    continue
                self._cdp.events.remove(ev)
                req_id = ev["params"]["requestId"]
                url = ev["params"]["request"]["url"]

                matched = None
                for pattern in self.extra_routes:
                    # CDP patterns use '*'; compare on the literal stem so the
                    # match here agrees with what Chrome routed to us.
                    if url.startswith(pattern.rstrip("*")):
                        matched = pattern
                        break

                if matched is not None:
                    ctype, body = self.extra_routes[matched]
                    await self._cdp.send("Fetch.fulfillRequest", {
                        "requestId": req_id,
                        "responseCode": 200,
                        "responseHeaders": [
                            {"name": "Content-Type", "value": ctype},
                            {"name": "Access-Control-Allow-Origin", "value": "*"},
                        ],
                        "body": base64.b64encode(body.encode()).decode(),
                    })
                    pending_extra.discard(matched)
                elif url.startswith(target):
                    await self._cdp.send("Fetch.fulfillRequest", {
                        "requestId": req_id,
                        "responseCode": 200,
                        "responseHeaders": [
                            {"name": "Content-Type", "value": "text/html; charset=utf-8"},
                        ],
                        "body": page_body,
                    })
                    page_done = True
                else:
                    # Not ours — let it go to the network rather than stalling it.
                    await self._cdp.send("Fetch.continueRequest", {"requestId": req_id})

            if page_done and not pending_extra:
                return
            await asyncio.sleep(0.1)

        if not page_done:
            raise CaptchaError("注入验证框失败")
        raise CaptchaError(f"拦截路由未被请求: {', '.join(sorted(pending_extra))}")

    async def _await_turnstile(self) -> None:
        """Wait until turnstile.render exists.

        Checking only `typeof turnstile !== 'undefined'` is not enough: the
        object appears before the script has finished wiring up.
        """
        assert self._cdp is not None
        deadline = time.monotonic() + self.timeout
        while time.monotonic() < deadline:
            r = await self._cdp.send("Runtime.evaluate", {
                "expression": (
                    "typeof turnstile !== 'undefined' "
                    "&& typeof turnstile.render === 'function'"
                ),
                "returnByValue": True,
            })
            if r.get("result", {}).get("result", {}).get("value") is True:
                return
            await asyncio.sleep(0.25)
        raise CaptchaError(
            "Turnstile 脚本未加载（通常是本机无法访问 challenges.cloudflare.com）"
        )

    async def solve(self) -> str:
        """One token. Each call renders a fresh widget, so tokens are distinct."""
        if self._cdp is None:
            await self.open()
        assert self._cdp is not None

        started = time.monotonic()
        r = await self._cdp.send("Runtime.evaluate", {
            "expression": f"window.__solve({int(self.timeout * 1000)})",
            "awaitPromise": True,
            "returnByValue": True,
        })
        result = r.get("result", {})
        if "exceptionDetails" in result:
            raise CaptchaError(
                f"求解失败: {result['exceptionDetails'].get('text', 'unknown')}"
            )
        token = result.get("result", {}).get("value")
        if not isinstance(token, str) or not token:
            raise CaptchaError(f"未取得令牌: {json.dumps(result)[:120]}")

        self.solves += 1
        self.last_solve_seconds = time.monotonic() - started
        return token

    async def close(self) -> None:
        """Release the browser. Leaking one per account exhausts the host.

        `kill()` alone is not enough: it signals and returns, so `poll()` stays
        None and Python warns "subprocess is still running". Worse on Windows,
        Chrome's child processes keep the profile directory open, so the rmtree
        below silently failed — which `ignore_errors=True` was hiding. We
        therefore reap the process before deleting, and retry the delete while
        handles drain.
        """
        if self._cdp is not None:
            await self._cdp.close()
            self._cdp = None

        if self._proc is not None:
            proc = self._proc
            self._proc = None
            try:
                proc.kill()
            except Exception:
                pass
            # Reap it. Without this the OS keeps the entry around and the
            # profile stays locked.
            for _ in range(40):
                if proc.poll() is not None:
                    break
                await asyncio.sleep(0.05)
            else:
                try:
                    proc.wait(timeout=2)
                except Exception:
                    pass

        if self._profile:
            profile = self._profile
            self._profile = None
            # Windows releases the directory a moment after the process dies.
            for attempt in range(20):
                shutil.rmtree(profile, ignore_errors=True)
                if not os.path.isdir(profile):
                    break
                await asyncio.sleep(0.1 * (attempt + 1) / 2)


async def solve_once(
    *, site_key: str, origin: str = DEFAULT_ORIGIN, headless: bool = True,
    browser_path: str = "", timeout: float = 90.0,
) -> str:
    """Convenience wrapper for a single token."""
    async with CaptchaSession(
        site_key=site_key, origin=origin, headless=headless,
        browser_path=browser_path, timeout=timeout,
    ) as s:
        return await s.solve()


if __name__ == "__main__":
    import sys

    async def _main() -> int:
        key = sys.argv[1] if len(sys.argv) > 1 else "0x4AAAAAAEK81_bky6MwoH4U"
        n = int(sys.argv[2]) if len(sys.argv) > 2 else 2
        async with CaptchaSession(site_key=key, headless=True, timeout=60) as s:
            for i in range(1, n + 1):
                t0 = time.monotonic()
                tok = await s.solve()
                print(f"  #{i} {time.monotonic() - t0:5.1f}s  {tok[:24]}… ({len(tok)} 字符)")
        return 0

    raise SystemExit(asyncio.run(_main()))

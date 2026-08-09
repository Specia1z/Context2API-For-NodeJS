"""
Self-hosted Turnstile solving service, speaking CapSolver's API.

Why the CapSolver shape rather than something simpler: the relay already has a
client for it (src/pool/captcha.mjs, whose solveTurnstileAgainst takes an
explicit apiBase), so pointing CAPSOLVER_BASE at this service switches the pool
over with no code change. It also means the async task model — createTask
returns immediately, the caller polls — which is what a caller wants when a
solve takes seconds.

Endpoints (subset of CapSolver's, enough for Turnstile):
    POST /createTask        {clientKey, task:{type,websiteURL,websiteKey}}
    POST /getTaskResult     {clientKey, taskId}
    POST /getBalance        {clientKey}
    GET  /health            pool state, for monitoring

Two things drive the design:

  · A browser pool, not a browser per request. Launching Chrome costs ~4s while
    a solve on an already-open session takes under 3s, so a cold launch per
    request would dominate the latency. Sessions are reused and retired after a
    while.

  · A hard concurrency cap. Each session owns a Chrome process; unbounded
    concurrency is exactly how a 40-account batch took the host down earlier —
    every solve timed out because nothing had CPU. Requests beyond the cap
    queue instead of spawning.

Run:
    python python/solver_service.py                    # 127.0.0.1:8191
    SOLVER_KEY=secret SOLVER_PORT=9000 python python/solver_service.py

Notes on parity with CapSolver:
  · Errors use CapSolver's shape (errorId / errorCode / errorDescription), which
    the existing client already parses.
  · `getBalance` reports the pool's spare capacity rather than money. Returning
    a fake currency figure would be worse than reporting something true.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
from typing import Any, Optional

import httpx

from turnstile_solver import (
    CaptchaError, CaptchaSession, find_browser, sweep_stale_profiles,
)

HOST = os.environ.get("SOLVER_HOST", "127.0.0.1")
PORT = int(os.environ.get("SOLVER_PORT", "8191"))

# Listen address forms, and what each actually accepts:
#
#   127.0.0.1  IPv4 loopback only (default — see the security note below)
#   ::1        IPv6 loopback only
#   0.0.0.0    all IPv4
#   ::         all IPv6 ONLY — measured IPV6_V6ONLY=1, so an IPv4 client gets
#              ECONNREFUSED. This surprises people who expect Linux-style
#              dual-stack from "::".
#   dual       both: asyncio binds one socket per family (host=None). Use this
#              rather than "::" when clients may arrive over either protocol.
#
# "dual" is spelled out instead of being inferred from "::" because silently
# widening a requested bind address would be the wrong kind of helpful.
DUAL_STACK_ALIASES = {"dual", "any", "*", "both"}


def _bind_host(value: str):
    """Translate SOLVER_HOST into what asyncio.start_server wants."""
    return None if value.strip().lower() in DUAL_STACK_ALIASES else value

# Optional shared secret. Empty means open — fine on loopback, not on a public
# interface, so the banner says so explicitly.
API_KEY = os.environ.get("SOLVER_KEY", "")
HEADLESS = os.environ.get("SOLVER_HEADLESS", "true").lower() != "false"
# Explicit browser path. Empty means probe the usual locations — fine on a
# normal install, but pinning it makes a base-image change that moves the binary
# fail at startup with a clear message instead of at the first solve.
BROWSER_PATH = os.environ.get("SOLVER_BROWSER_PATH", "")
# In-flight renders allowed on the shared page. One browser serves all requests
# (measured: 5 concurrent renders on one page in 8.7s, all tokens distinct), so
# this bounds page resources rather than process count.
MAX_CONCURRENT = int(os.environ.get("SOLVER_MAX_CONCURRENT", "6"))
SOLVE_TIMEOUT = float(os.environ.get("SOLVER_TIMEOUT", "90"))
# Rebuild the window periodically. Conservative rather than measured: verifying
# whether a page really degrades would have cost a 20-solve endurance run.
WINDOW_MAX_SOLVES = int(os.environ.get("SOLVER_WINDOW_MAX_SOLVES", "50"))
WINDOW_MAX_AGE = float(os.environ.get("SOLVER_WINDOW_MAX_AGE", "900"))
# Finished tasks are kept briefly so a poller can still collect the result.
TASK_TTL = 300.0


class SharedWindow:
    """One browser, one page, all requests.

    Measured against real Cloudflare: a single page renders several widgets
    concurrently and each returns a DISTINCT token — 3 at once in 5.8s, 5 at
    once in 8.7s. So concurrency does not need a browser per request, which is
    what the previous pool did; memory drops from N x ~300MB to one browser.

    The trade-off is a single point of failure: if the page wedges, every request
    fails. Hence the rebuild rules below and the retry in solve().

    Keyed by (origin, siteKey): the page is bound to one origin and one site key,
    so a different pair needs its own window.
    """

    def __init__(self) -> None:
        self._windows: dict[tuple, CaptchaSession] = {}
        self._meta: dict[tuple, dict] = {}
        # Per-key lock so two requests cannot both build the same window.
        self._locks: dict[tuple, asyncio.Lock] = {}
        # Caps in-flight renders. One page can serve many, but not unbounded:
        # each pending widget holds page resources.
        self._slots = asyncio.Semaphore(MAX_CONCURRENT)
        self.solved = 0
        self.failed = 0
        self.rebuilds = 0

    def _lock(self, key: tuple) -> asyncio.Lock:
        if key not in self._locks:
            self._locks[key] = asyncio.Lock()
        return self._locks[key]

    async def _window(self, key: tuple, origin: str, site_key: str) -> CaptchaSession:
        async with self._lock(key):
            session = self._windows.get(key)
            meta = self._meta.get(key)
            # Rebuild on age or use count. Not measured to be necessary — a
            # 20-solve endurance run would have cost 20 real solves — so this is
            # a deliberately conservative guard against a page that has
            # accumulated too much state to keep earning fresh tokens.
            if session is not None and meta is not None:
                stale = (
                    meta["solves"] >= WINDOW_MAX_SOLVES
                    or time.monotonic() - meta["created"] > WINDOW_MAX_AGE
                )
                if stale:
                    await self._retire(key)
                    session = None

            if session is None:
                session = CaptchaSession(
                    site_key=site_key, origin=origin,
                    headless=HEADLESS, browser_path=BROWSER_PATH,
                    timeout=SOLVE_TIMEOUT,
                )
                await session.open()
                self._windows[key] = session
                self._meta[key] = {"created": time.monotonic(), "solves": 0}
                self.rebuilds += 1
            return session

    async def _retire(self, key: tuple) -> None:
        session = self._windows.pop(key, None)
        self._meta.pop(key, None)
        if session is not None:
            try:
                await session.close()
            except Exception:
                pass

    async def solve(self, website_url: str, site_key: str) -> str:
        origin = _origin_of(website_url)
        key = (origin, site_key)

        async with self._slots:
            session = await self._window(key, origin, site_key)
            try:
                token = await session.solve()
            except Exception:
                # A wedged page would fail every subsequent request, so drop it
                # and try once on a fresh one before giving up.
                self.failed += 1
                await self._retire(key)
                session = await self._window(key, origin, site_key)
                token = await session.solve()

            meta = self._meta.get(key)
            if meta is not None:
                meta["solves"] += 1
            self.solved += 1
            return token

    async def close_all(self) -> None:
        for key in list(self._windows):
            await self._retire(key)

    def stats(self) -> dict:
        return {
            "windows": len(self._windows),
            "max_concurrent": MAX_CONCURRENT,
            "in_flight": MAX_CONCURRENT - self._slots._value,
            "solved": self.solved,
            "failed": self.failed,
            "rebuilds": self.rebuilds,
            "solves_per_window": {
                f"{k[0]}|{k[1][:10]}": v["solves"] for k, v in self._meta.items()
            },
        }


def _origin_of(url: str) -> str:
    """Scheme + host. The solver navigates to <origin>/__captcha_solver."""
    if "://" not in url:
        return "https://" + url.split("/")[0]
    scheme, rest = url.split("://", 1)
    return f"{scheme}://{rest.split('/')[0]}"


# ---------------------------------------------------------------------------
# Task registry
# ---------------------------------------------------------------------------

class Task:
    __slots__ = ("id", "status", "token", "error", "created", "finished")

    def __init__(self) -> None:
        self.id = str(uuid.uuid4())
        self.status = "processing"
        self.token: Optional[str] = None
        self.error: Optional[str] = None
        self.created = time.monotonic()
        self.finished: Optional[float] = None


class Registry:
    def __init__(self) -> None:
        self._tasks: dict[str, Task] = {}

    def create(self) -> Task:
        self._sweep()
        task = Task()
        self._tasks[task.id] = task
        return task

    def get(self, task_id: str) -> Optional[Task]:
        return self._tasks.get(task_id)

    def _sweep(self) -> None:
        now = time.monotonic()
        for tid in [
            t.id for t in self._tasks.values()
            if t.finished is not None and now - t.finished > TASK_TTL
        ]:
            self._tasks.pop(tid, None)


POOL = SharedWindow()
TASKS = Registry()


async def _run_task(task: Task, website_url: str, site_key: str) -> None:
    try:
        # Hard ceiling around the whole attempt.
        #
        # The inner steps have their own timeouts, but nothing bounded the
        # attempt as a WHOLE: waiting for a debug port, queueing on the
        # concurrency semaphore, or a retry after a failed solve could each add
        # up past SOLVE_TIMEOUT. Observed on a live deployment — a task sat at
        # "processing" for over 150s and never produced an error, which is worse
        # than failing: the caller has nothing to act on.
        #
        # Generous multiplier because one retry on a fresh window is legitimate,
        # and the queue wait is not the solve's fault.
        task.token = await asyncio.wait_for(
            POOL.solve(website_url, site_key),
            timeout=SOLVE_TIMEOUT * 2 + 30,
        )
        task.status = "ready"
    except asyncio.TimeoutError:
        task.status = "failed"
        task.error = (
            f"整体超时（{SOLVE_TIMEOUT * 2 + 30:.0f}s）。"
            "常见原因：容器无法访问 challenges.cloudflare.com，"
            "或浏览器启动缓慢。请查看服务日志。"
        )
    except CaptchaError as e:
        task.status = "failed"
        task.error = str(e)
    except Exception as e:  # unexpected — still surface it as a task failure
        task.status = "failed"
        task.error = f"{type(e).__name__}: {e}"
    finally:
        task.finished = time.monotonic()


# ---------------------------------------------------------------------------
# HTTP (asyncio, no framework — keeps the dependency list at websockets+httpx)
# ---------------------------------------------------------------------------

def _err(code: str, desc: str, error_id: int = 1) -> dict:
    """CapSolver's error shape, which the existing client already parses."""
    return {"errorId": error_id, "errorCode": code, "errorDescription": desc}


def _auth_ok(body: dict) -> bool:
    if not API_KEY:
        return True
    return body.get("clientKey") == API_KEY


async def _handle(path: str, body: dict) -> tuple[int, dict]:
    if path == "/createTask":
        if not _auth_ok(body):
            return 200, _err("ERROR_KEY_DENIED_ACCESS", "clientKey 无效")
        task_spec = body.get("task") or {}
        ttype = task_spec.get("type", "")
        # Accept the ProxyLess variants; a proxied task would need credentials
        # we deliberately do not take (Chrome cannot carry proxy auth).
        if "Turnstile" not in ttype:
            return 200, _err("ERROR_TASK_NOT_SUPPORTED", f"不支持的任务类型: {ttype}")
        website_url = task_spec.get("websiteURL") or ""
        site_key = task_spec.get("websiteKey") or ""
        if not website_url or not site_key:
            return 200, _err("ERROR_INVALID_TASK_DATA", "缺少 websiteURL 或 websiteKey")

        task = TASKS.create()
        asyncio.create_task(_run_task(task, website_url, site_key))
        return 200, {"errorId": 0, "status": "idle", "taskId": task.id}

    if path == "/getTaskResult":
        if not _auth_ok(body):
            return 200, _err("ERROR_KEY_DENIED_ACCESS", "clientKey 无效")
        task = TASKS.get(body.get("taskId", ""))
        if task is None:
            return 200, _err("ERROR_TASKID_INVALID", "taskId 不存在或已过期")
        if task.status == "processing":
            return 200, {"errorId": 0, "taskId": task.id, "status": "processing"}
        if task.status == "ready":
            return 200, {
                "errorId": 0, "taskId": task.id, "status": "ready",
                "solution": {"token": task.token, "type": "turnstile"},
            }
        return 200, _err("ERROR_CAPTCHA_SOLVE_FAILED", task.error or "求解失败")

    if path == "/getBalance":
        if not _auth_ok(body):
            return 200, _err("ERROR_KEY_DENIED_ACCESS", "clientKey 无效")
        st = POOL.stats()
        # Spare capacity, not money. A fabricated currency figure would be worse
        # than reporting something true.
        return 200, {
            "errorId": 0,
            "balance": max(0, MAX_CONCURRENT - st["in_flight"]),
            "packages": [],
            "pool": st,
        }

    return 404, _err("ERROR_UNKNOWN_ENDPOINT", f"未知端点: {path}")


async def _client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        request_line = await asyncio.wait_for(reader.readline(), timeout=15)
        if not request_line:
            return
        parts = request_line.decode("latin-1").split()
        if len(parts) < 2:
            return
        method, path = parts[0], parts[1]

        headers: dict[str, str] = {}
        while True:
            line = await asyncio.wait_for(reader.readline(), timeout=15)
            if line in (b"\r\n", b"\n", b""):
                break
            k, _, v = line.decode("latin-1").partition(":")
            headers[k.strip().lower()] = v.strip()

        raw = b""
        length = int(headers.get("content-length", "0") or 0)
        if length:
            raw = await asyncio.wait_for(reader.readexactly(length), timeout=30)

        if method == "GET" and path.startswith("/health"):
            status, payload = 200, {"status": "ok", **POOL.stats()}
        elif method != "POST":
            status, payload = 405, _err("ERROR_METHOD_NOT_ALLOWED", "仅支持 POST")
        else:
            try:
                body = json.loads(raw or b"{}")
            except json.JSONDecodeError:
                status, payload = 200, _err("ERROR_JSON_INVALID", "请求体不是合法 JSON")
            else:
                status, payload = await _handle(path.split("?")[0], body)

        data = json.dumps(payload, ensure_ascii=False).encode()
        writer.write(
            b"HTTP/1.1 %d %s\r\n" % (status, b"OK" if status == 200 else b"ERROR")
            + b"Content-Type: application/json; charset=utf-8\r\n"
            + b"Content-Length: %d\r\n" % len(data)
            + b"Connection: close\r\n\r\n"
            + data
        )
        await writer.drain()
    except (asyncio.TimeoutError, asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def _check_cloudflare() -> tuple[bool, str]:
    """Verify the Turnstile script is reachable.

    This is the failure that looks like a hang: the browser loads our page, the
    script never arrives, and the widget's callback never fires. Checking at
    startup turns a 150-second mystery into one line in the banner.
    """
    url = "https://challenges.cloudflare.com/turnstile/v0/api.js"
    try:
        async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
            r = await client.get(url)
        if r.status_code == 200 and len(r.content) > 1000:
            return True, f"可访问（{len(r.content)} 字节）"
        return False, f"异常响应 HTTP {r.status_code}，{len(r.content)} 字节"
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"


async def main() -> None:
    # Validate the CONFIGURED path, not just any browser on the box. Checking
    # find_browser("") instead let a wrong SOLVER_BROWSER_PATH start cleanly and
    # only fail at the first solve — the opposite of why the setting exists.
    exe = find_browser(BROWSER_PATH)
    if not exe:
        raise SystemExit(
            f"未找到可用浏览器: SOLVER_BROWSER_PATH={BROWSER_PATH!r}"
            if BROWSER_PATH
            else "未找到可用浏览器（Chrome / Edge / Chromium），"
                 "可用 SOLVER_BROWSER_PATH 指定路径"
        )

    # Reclaim profiles left by processes that were killed rather than closed —
    # a hard kill skips close(), and they accumulate (measured: 51 orphaned
    # directories after a series of test runs).
    swept = sweep_stale_profiles()

    # Can we even reach Cloudflare? Without this the service starts happily and
    # every task hangs, which is a slow and confusing way to learn the container
    # has no route out. Warn rather than exit: a proxy-only network may still
    # work for the browser even when this check fails.
    cf_ok, cf_note = await _check_cloudflare()

    server = await asyncio.start_server(_client, _bind_host(HOST), PORT)
    # Report the sockets actually bound rather than the requested string: with
    # "dual" there are two, and with "::" only IPv6 is reachable — both worth
    # seeing before wondering why a client cannot connect.
    bound = []
    for sock in server.sockets:
        family = "IPv6" if sock.family.name == "AF_INET6" else "IPv4"
        addr, port = sock.getsockname()[:2]
        bound.append(f"{family} {addr}:{port}")
    LOOPBACK = {"127.0.0.1", "localhost", "::1"}
    exposed = HOST not in LOOPBACK
    print("=" * 62)
    print("  Turnstile 求解服务（CapSolver 兼容）")
    print(f"  监听      {' + '.join(bound)}")
    if HOST.strip() == "::":
        print("            ⚠ \"::\" 仅接受 IPv6；需同时支持 IPv4 请用 SOLVER_HOST=dual")
    print(f"  浏览器    {exe}")
    print(f"  平台      {sys.platform}"
          + ("  （已启用 --no-sandbox / --disable-dev-shm-usage）"
             if sys.platform.startswith("linux") else ""))
    print(f"  无头      {HEADLESS}")
    print(f"  并发上限  {MAX_CONCURRENT}（共用单个浏览器窗口）")
    if swept:
        print(f"  已清理    {swept} 个残留浏览器 profile")
    if cf_ok:
        print(f"  Cloudflare {cf_note}")
    else:
        print(f"  Cloudflare ⚠ 不可访问 —— {cf_note}")
        print("             求解将会超时。请检查容器出网、DNS 或代理设置。")
    if API_KEY:
        print("  鉴权      clientKey 校验已开启")
    else:
        print("  鉴权      未设置 SOLVER_KEY"
              + ("  ⚠ 正在监听非本地地址，任何人都可调用！" if exposed else "（仅本地监听）"))
    print()
    print("  接入方式：把 CAPSOLVER_BASE 指向本服务地址，中继无需改代码。")
    print("=" * 62)
    try:
        async with server:
            await server.serve_forever()
    finally:
        await POOL.close_all()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n已停止")

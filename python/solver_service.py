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

from turnstile_solver import CaptchaError, CaptchaSession, find_browser

HOST = os.environ.get("SOLVER_HOST", "127.0.0.1")
PORT = int(os.environ.get("SOLVER_PORT", "8191"))
# Optional shared secret. Empty means open — fine on loopback, not on a public
# interface, so the banner says so explicitly.
API_KEY = os.environ.get("SOLVER_KEY", "")
HEADLESS = os.environ.get("SOLVER_HEADLESS", "true").lower() != "false"
# Each session is a Chrome process. Default is deliberately small.
MAX_SESSIONS = int(os.environ.get("SOLVER_MAX_SESSIONS", "3"))
SOLVE_TIMEOUT = float(os.environ.get("SOLVER_TIMEOUT", "90"))
# Sessions are retired on age and use count: a long-lived profile accumulates
# Cloudflare state that eventually stops earning fresh tokens.
SESSION_MAX_SOLVES = int(os.environ.get("SOLVER_SESSION_MAX_SOLVES", "20"))
SESSION_MAX_AGE = float(os.environ.get("SOLVER_SESSION_MAX_AGE", "900"))
# Finished tasks are kept briefly so a poller can still collect the result.
TASK_TTL = 300.0


class _Pooled:
    """One reusable session plus the bookkeeping to retire it."""

    def __init__(self, session: CaptchaSession) -> None:
        self.session = session
        self.created = time.monotonic()
        self.solves = 0

    def expired(self) -> bool:
        return (
            self.solves >= SESSION_MAX_SOLVES
            or time.monotonic() - self.created > SESSION_MAX_AGE
        )


class SolverPool:
    """Keyed pool of browser sessions.

    Keyed by (origin, siteKey, headless): a session's page is bound to one
    origin and one site key, so sessions cannot be shared across them.
    """

    def __init__(self) -> None:
        self._idle: dict[tuple, list[_Pooled]] = {}
        self._lock = asyncio.Lock()
        self._slots = asyncio.Semaphore(MAX_SESSIONS)
        self.live = 0
        self.solved = 0
        self.failed = 0

    async def solve(self, website_url: str, site_key: str) -> str:
        origin = _origin_of(website_url)
        key = (origin, site_key, HEADLESS)

        # Bound total browsers. Waiters queue here rather than launching.
        async with self._slots:
            pooled = await self._take(key)
            fresh = pooled is None
            if pooled is None:
                session = CaptchaSession(
                    site_key=site_key, origin=origin,
                    headless=HEADLESS, timeout=SOLVE_TIMEOUT,
                )
                await session.open()
                pooled = _Pooled(session)
                self.live += 1

            try:
                token = await pooled.session.solve()
            except Exception:
                # Never return a broken session to the pool — a session whose
                # page is wedged would fail every request that reused it.
                await self._discard(pooled)
                self.failed += 1
                if fresh:
                    raise
                # A reused session may simply have gone stale; one retry on a
                # brand-new session distinguishes that from a real failure.
                session = CaptchaSession(
                    site_key=site_key, origin=origin,
                    headless=HEADLESS, timeout=SOLVE_TIMEOUT,
                )
                await session.open()
                pooled = _Pooled(session)
                self.live += 1
                token = await pooled.session.solve()

            pooled.solves += 1
            self.solved += 1
            if pooled.expired():
                await self._discard(pooled)
            else:
                async with self._lock:
                    self._idle.setdefault(key, []).append(pooled)
            return token

    async def _take(self, key: tuple) -> Optional[_Pooled]:
        async with self._lock:
            bucket = self._idle.get(key) or []
            while bucket:
                pooled = bucket.pop()
                if not pooled.expired():
                    return pooled
                asyncio.create_task(self._discard(pooled))
            return None

    async def _discard(self, pooled: _Pooled) -> None:
        try:
            await pooled.session.close()
        except Exception:
            pass
        self.live = max(0, self.live - 1)

    async def close_all(self) -> None:
        async with self._lock:
            buckets = list(self._idle.values())
            self._idle.clear()
        for bucket in buckets:
            for pooled in bucket:
                await self._discard(pooled)

    def stats(self) -> dict:
        idle = sum(len(b) for b in self._idle.values())
        return {
            "live_sessions": self.live,
            "idle_sessions": idle,
            "max_sessions": MAX_SESSIONS,
            "solved": self.solved,
            "failed": self.failed,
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


POOL = SolverPool()
TASKS = Registry()


async def _run_task(task: Task, website_url: str, site_key: str) -> None:
    try:
        task.token = await POOL.solve(website_url, site_key)
        task.status = "ready"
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
            "balance": max(0, MAX_SESSIONS - st["live_sessions"]),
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


async def main() -> None:
    if not find_browser(""):
        raise SystemExit("未找到可用浏览器（Chrome / Edge / Chromium）")

    exe = find_browser("")
    server = await asyncio.start_server(_client, HOST, PORT)
    exposed = HOST not in ("127.0.0.1", "localhost", "::1")
    print("=" * 62)
    print("  Turnstile 求解服务（CapSolver 兼容）")
    print(f"  监听      http://{HOST}:{PORT}")
    print(f"  浏览器    {exe}")
    print(f"  平台      {sys.platform}"
          + ("  （已启用 --no-sandbox / --disable-dev-shm-usage）"
             if sys.platform.startswith("linux") else ""))
    print(f"  无头      {HEADLESS}")
    print(f"  会话上限  {MAX_SESSIONS}（每个会话一个浏览器进程）")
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

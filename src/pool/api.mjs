/**
 * Pool REST + SSE API.
 *
 * Wire-compatible with the Go implementation it replaces, so an existing relay
 * pointed at `ACCOUNT_POOL_URL` keeps working without changes:
 *   GET  /api/keys?format=detail|plain|env
 *   POST /api/keys/report
 *   POST /api/usage/ingest
 *
 * Auth model (three ways in, checked in order):
 *   1. no API_TOKEN and no ADMIN_PASSWORD → fully open (local dev)
 *   2. `Authorization: Bearer <API_TOKEN>` → the relay's service credential
 *   3. a signed session token from POST /api/login → the web UI
 *
 * The static token comparison is constant-time. A plain `===` leaks length and
 * prefix information through timing — cheap to avoid, and this token guards
 * every key in the pool.
 */
import { Router } from "express";
import { timingSafeEqual, createHmac, randomBytes, scryptSync } from "node:crypto";
import { Status, maskKey } from "./store.mjs";
import { refreshOne, refreshAll, restoreFunded, reportBadKey } from "./credits.mjs";
import { CREDITS_PER_USD, CREDITS_PER_ACCOUNT } from "./registrar.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.api");

/**
 * Compact view of a stored device fingerprint.
 *
 * Returns null for rows predating the column, so the UI can distinguish
 * "registered before fingerprints existed" from "fingerprint present".
 */
function summariseDevice(json) {
  if (!json) return null;
  try {
    const d = JSON.parse(json);
    if (!d?.visitorId) return null;
    const c = d.components ?? {};
    const screen = Array.isArray(c.screenResolution)
      ? c.screenResolution.join("×")
      : c.screenResolution ?? "";
    // GPU renderer only — the vendor prefix is redundant next to it.
    const gpu = String(c.webgl ?? "").split("~")[1] ?? "";
    return {
      visitorId: d.visitorId,
      platform: c.platform ?? "",
      screen,
      gpu,
      timezone: c.timezone ?? "",
      cores: c.hardwareConcurrency ?? null,
      memory: c.deviceMemory ?? null,
    };
  } catch {
    return null;
  }
}

/** Length-safe constant-time string compare. */function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Hash a password with a random salt (scrypt: memory-hard, no dependency). */
export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(":");
  if (!salt || !hash) return false;
  return safeEqual(scryptSync(password, salt, 64).toString("hex"), hash);
}

/** Minimal signed session token: base64(payload).hmac — stateless, no store. */
function signToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(token, secret) {
  const [body, sig] = String(token).split(".");
  if (!body || !sig) return null;
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * @param {{store, view, jobs, autofill, proxies, config, deps}} ctx
 */
export function createPoolRouter(ctx) {
  const { store, view, jobs, autofill, proxies, config, deps, service } = ctx;
  const router = Router();
  const adminCfg = config.admin;
  // Random when unset: sessions then die on restart, which is the safe default
  // (an attacker can't forge tokens against a secret that doesn't persist).
  const jwtSecret = adminCfg.jwtSecret || randomBytes(32).toString("hex");
  const authRequired = Boolean(adminCfg.apiToken || adminCfg.passwordHash || adminCfg.password);

  const authOk = (req) => {
    if (!authRequired) return true;
    const header = req.get("authorization") || "";
    // EventSource cannot set headers, so SSE clients pass the token as a query
    // param. Accepted only as a fallback, and only for GETs.
    const token = header.startsWith("Bearer ")
      ? header.slice(7)
      : (req.method === "GET" ? String(req.query.token || "") : "");
    if (!token) return false;
    if (adminCfg.apiToken && safeEqual(token, adminCfg.apiToken)) return true;
    return Boolean(verifyToken(token, jwtSecret));
  };

  const auth = (req, res, next) => {
    if (authOk(req)) return next();
    res.status(401).json({ error: "invalid or missing API token" });
  };

  /** Wrap an async handler so a rejection becomes a 500, never an unhandled rejection. */
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ---------- public ----------

  router.get("/health", (req, res) => {
    res.json({
      status: "ok",
      auth_required: authRequired,
      mail_configured: Boolean(service.mail),
      time: new Date().toISOString(),
    });
  });

  router.post("/login", (req, res) => {
    const { password } = req.body ?? {};
    const stored = adminCfg.passwordHash;
    const ok = stored
      ? verifyPassword(password ?? "", stored)
      : adminCfg.password
        ? safeEqual(password ?? "", adminCfg.password)
        : true; // no password configured → open
    if (!ok) return res.status(401).json({ error: "密码错误" });
    const exp = Date.now() + adminCfg.sessionTtlHours * 3600_000;
    res.json({ token: signToken({ sub: "admin", exp }, jwtSecret), open: !stored && !adminCfg.password });
  });

  // ---------- keys (the relay's read path) ----------

  /**
   * Served from the snapshot view, never a direct SQLite read: at 10k accounts
   * a full scan blocks the event loop for 7-9 ms, which under concurrency
   * stalls every other in-flight request (measured p95 440 ms → 18 ms).
   */
  router.get("/keys", auth, (req, res) => {
    // Pre-serialized and reused until the pool changes — see PoolView.keysJson.
    // At 10k accounts, re-running JSON.stringify per request cost ~3.7 ms of
    // pure CPU and capped this endpoint at ~170 rps. Sending the cached string
    // also skips Express's own re-encode.
    const q = req.query.format;
    const format = ["detail", "plain", "env"].includes(q) ? q : "json";
    const body = view.keysJson(format);
    res.type(format === "plain" || format === "env" ? "text/plain" : "json").send(body);
  });

  router.post("/keys/report", auth, wrap(async (req, res) => {
    const { key, reason } = req.body ?? {};
    if (!key) return res.status(400).json({ error: 'body must be {"key":"...","reason":"..."}' });
    const out = await reportBadKey(deps, key, reason ?? "");
    view.views.invalidate();
    res.json(out);
  }));

  // ---------- accounts ----------

  router.get("/stats", auth, (req, res) => res.json(view.stats()));

  router.get("/accounts", auth, (req, res) => {
    const accounts = store.listAccounts(req.query.status || null)
      // Never ship live session credentials to a browser.
      .map(({ session_cookies, device, ...rest }) => ({
        ...rest,
        has_cookies: Boolean(session_cookies),
        // Summarised, not raw: the stored blob holds the full component set
        // (canvas/webgl/fonts digests), which is bulky and of no use to the UI.
        // The visitor id plus the two traits worth eyeballing are enough to
        // confirm each account looks like a distinct machine.
        device: summariseDevice(device),
      }));
    res.json({ accounts, count: accounts.length });
  });

  router.delete("/accounts/:id", auth, (req, res) => {
    const ok = view.mutate((s) => s.deleteAccount(Number(req.params.id)));
    if (!ok) return res.status(404).json({ error: "account not found" });
    res.json({ deleted: Number(req.params.id) });
  });

  router.delete("/accounts", auth, (req, res) => {
    const status = req.query.status;
    // Active accounts are excluded so a mistyped query can't wipe working keys.
    if (![Status.FAILED, Status.DISABLED, Status.EXHAUSTED].includes(status)) {
      return res.status(400).json({ error: "status must be one of: failed, disabled, exhausted" });
    }
    res.json({ deleted: view.mutate((s) => s.deleteByStatus(status)), status });
  });

  // ---------- credits ----------

  router.post("/accounts/:id/refresh-credits", auth, wrap(async (req, res) => {
    const account = store.getAccount(Number(req.params.id));
    if (!account) return res.status(404).json({ error: "account not found" });
    const out = await refreshOne(deps, account);
    view.views.invalidate();
    res.json({ id: account.id, ...out });
  }));

  router.post("/credits/refresh", auth, wrap(async (req, res) => {
    const out = await refreshAll(deps, store.listForRefresh(), { concurrency: 5 });
    view.views.invalidate();
    res.json(out);
  }));

  router.post("/credits/restore", auth, (req, res) => {
    const restored = view.mutate(() => restoreFunded(store, config.keys.minUsableCredits));
    res.json({ restored });
  });

  // ---------- registration ----------

  router.post("/register", auth, (req, res) => {
    // Checks the LIVE provider, not the boot-time config: mail can be
    // configured from the UI without a restart.
    if (!service.mail) {
      return res.status(412).json({
        error: service.mailError || "邮箱服务未配置，请先在「设置」中填写邮箱服务",
      });
    }
    const { count, target_credits: targetCredits, target_usd: targetUsd } = req.body ?? {};
    const opts = {
      concurrency: service.settings.registrar.concurrency,
      maxRetries: service.settings.registrar.maxRetries,
    };

    if (targetCredits > 0 || targetUsd > 0) {
      const target = targetCredits > 0 ? Math.ceil(targetCredits) : Math.ceil(targetUsd * CREDITS_PER_USD);
      const gap = target - view.stats().credits;
      const maxAccounts = 3000;
      if (gap > maxAccounts * CREDITS_PER_ACCOUNT) {
        return res.status(400).json({
          error: `缺口过大: 需注册约 ${Math.ceil(gap / CREDITS_PER_ACCOUNT)} 个账号，单任务上限 ${maxAccounts}`,
        });
      }
      if (!jobs.startTarget(target, opts)) {
        return res.status(409).json({ error: "已有注册任务在运行" });
      }
      return res.status(202).json({ ...jobs.snapshot(), mode: "target", target_credits: target });
    }

    if (!Number.isInteger(count) || count < 1 || count > 100) {
      return res.status(400).json({ error: "count must be between 1 and 100" });
    }
    if (!jobs.start(count, opts)) return res.status(409).json({ error: "已有注册任务在运行" });
    res.status(202).json({ ...jobs.snapshot(), mode: "count", count });
  });

  router.get("/register/status", auth, (req, res) => res.json(jobs.snapshot()));

  router.post("/register/cancel", auth, (req, res) => res.json({ cancelled: jobs.cancel() }));

  /**
   * Live job stream. Replays the backlog first so a reconnecting client catches
   * up mid-job, then streams live.
   *
   * A heartbeat is mandatory: an idle SSE connection gets reaped by proxies and
   * load balancers, and a registration round can legitimately be silent for
   * minutes while it waits on upstream.
   */
  router.get("/register/stream", auth, (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // `ts` travels inside the payload: the event was produced when the pool
    // published it, not when the browser received it. Without this a backlog
    // replay stamps every line with the reconnect instant — 77 lines all
    // reading 00:47:17, which destroys any sense of how long a step took.
    const send = (e) =>
      res.write(
        `event: ${e.event}\nid: ${e.seq}\ndata: ${JSON.stringify({ ...e.data, __ts: e.ts })}\n\n`,
      );

    for (const e of jobs.backlog()) send(e);
    if (!jobs.running) return res.end();

    const onEvent = (e) => {
      send(e);
      if (e.event === "done") res.end();
    };
    jobs.on("event", onEvent);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);

    // Client disconnect must NOT cancel the job — it is spending real money.
    req.on("close", () => {
      clearInterval(heartbeat);
      jobs.off("event", onEvent);
    });
  });

  // ---------- usage ingest (from the relay) ----------

  router.post("/usage/ingest", auth, (req, res) => {
    const { per_key: perKey = {}, total = {} } = req.body ?? {};
    // Resolve masked → account_id once here, so the join stops depending on two
    // independent implementations of maskKey agreeing forever.
    const byMask = new Map(
      store.listAccounts(Status.ACTIVE)
        .filter((a) => a.ctx_key)
        .map((a) => [maskKey(a.ctx_key), a.id]),
    );
    const rows = Object.entries(perKey).map(([maskedKey, u]) => ({
      maskedKey, accountId: byMask.get(maskedKey) ?? null, ...u,
    }));
    if (rows.length) store.upsertKeyUsage(rows);
    store.insertUsageSample({ ...total, costUsd: store.sumCostUsd() });
    res.json({ ok: true, keys: rows.length });
  });

  router.get("/usage", auth, (req, res) => {
    const hours = Math.max(1, Number(req.query.hours) || 24);
    const keys = store.listKeyUsage();
    const total = keys.reduce((acc, k) => {
      for (const f of ["requests", "prompt_tokens", "completion_tokens", "total_tokens",
        "cache_read_tokens", "cache_write_tokens", "credits_spent", "cost_usd"]) {
        acc[f] = (acc[f] ?? 0) + (k[f] ?? 0);
      }
      if (k.requests > 0) acc.active_keys = (acc.active_keys ?? 0) + 1;
      return acc;
    }, {});
    res.json({
      per_key: keys,
      total,
      samples: store.listUsageSamples(hours),
      window_hours: hours,
      total_balance: view.stats().credits,
    });
  });

  // ---------- settings (mail + registrar) ----------

  router.get("/settings", auth, (req, res) => res.json(service.settingsView()));

  router.put("/settings", auth, (req, res) => {
    try {
      res.json(service.updateSettings(req.body ?? {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * Verify mail settings by creating a real mailbox.
   *
   * Accepts an optional override body so the UI can test values BEFORE saving —
   * validating only what is already persisted would force users to save a
   * broken config to find out it is broken.
   */
  router.post("/settings/test-mail", auth, wrap(async (req, res) => {
    res.json(await service.testMail(req.body?.mail ?? {}));
  }));

  // ---------- proxies ----------

  router.get("/proxies", auth, (req, res) => {
    res.json({
      enabled: proxies.enabled,
      describe: proxies.describe(),
      cooldownSec: proxies.cooldownSec,
      maxCooldownSec: proxies.maxCooldownSec,
      maxFailures: proxies.maxFailures,
      proxies: store.listProxies().map((p) => ({
        ...p,
        url: p.url.replace(/\/\/[^@]+@/, "//***@"),
        // Precomputed so the browser does not have to reason about SQLite's
        // UTC-without-timezone datetime format.
        coolingSec: p.cooldown_until
          ? Math.max(0, Math.round((new Date(p.cooldown_until + "Z") - Date.now()) / 1000))
          : 0,
      })),
    });
  });

  router.put("/proxies", auth, (req, res) => {
    const { urls, enabled } = req.body ?? {};
    try {
      if (Array.isArray(urls)) proxies.replaceAll(urls);
      // Through the service so the toggle is written to the DB — a bare
      // proxies.setEnabled() only flips a field and is lost on restart.
      if (typeof enabled === "boolean") service.saveProxyEnabled(enabled);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    res.json({ enabled: proxies.enabled, describe: proxies.describe(), proxies: store.listProxies() });
  });

  router.post("/proxies/check", auth, wrap(async (req, res) => res.json(await proxies.checkAll())));

  router.post("/proxies/prune", auth, (req, res) => res.json({ removed: proxies.pruneDead() }));

  /** Clear cooldowns so proxies re-enter rotation immediately ("retry now"). */
  router.post("/proxies/reset-cooldown", auth, (req, res) => {
    const id = req.body?.id;
    res.json({ reset: proxies.resetCooldown(id === undefined ? null : Number(id)) });
  });

  /** Re-enable a proxy that was auto-disabled after repeated failures. */
  router.post("/proxies/:id/enable", auth, (req, res) => {
    const id = Number(req.params.id);
    store.setProxyEnabled(id, true);
    proxies.resetCooldown(id);
    res.json({ enabled: true, id });
  });

  // ---------- autofill ----------

  router.get("/autofill/status", auth, (req, res) => res.json(autofill.status()));

  router.post("/autofill/check", auth, (req, res) => {
    // Honours every gate — a "check now", not an override.
    const skip = autofill.check({
      concurrency: config.registrar.concurrency,
      maxRetries: config.registrar.maxRetries,
    });
    res.json({ started: skip === "", skip, status: autofill.status() });
  });

  router.put("/autofill", auth, (req, res) => {
    const next = { ...autofill.cfg, ...req.body };
    if (next.enabled && next.targetCredits <= next.minCredits) {
      return res.status(400).json({
        error: `targetCredits (${next.targetCredits}) 必须大于 minCredits (${next.minCredits})，否则会反复抖动`,
      });
    }
    // Persisted via the service; setConfig alone is in-memory only.
    res.json(service.saveAutofill(next));
  });

  // ---------- diagnostics ----------

  router.get("/cache", auth, (req, res) => res.json({ snapshots: view.cacheStats() }));

  // Router-level error handler: an exception here must not take down the relay
  // sharing this process.
  router.use((err, req, res, _next) => {
    log.error("API 处理失败", { path: req.path, err });
    if (res.headersSent) return;
    res.status(500).json({ error: err.message });
  });

  return router;
}

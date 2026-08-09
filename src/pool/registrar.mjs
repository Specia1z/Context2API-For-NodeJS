/**
 * Registration orchestration: mailbox → signup → key → credits, in bulk.
 *
 * Structure:
 *   registerOne  — one account, one pipeline, every step persisted
 *   registerBatch— N accounts with bounded concurrency and per-item retry
 *   JobRunner    — a single detached batch with live progress events
 *
 * Design decisions that came out of the previous implementations:
 *
 *   - The DB row is created BEFORE the first network call. A crash mid-signup
 *     then leaves a visible `pending`/`failed` row instead of a burned mailbox
 *     with no trace, which is what makes partial failures diagnosable.
 *
 *   - Concurrency is bounded by a semaphore AND spaced by a launch gap.
 *     The semaphore caps parallelism; the gap smooths the initial burst, which
 *     is what actually trips upstream rate limiting. (Measured: 20 simultaneous
 *     signup POSTs drew no 429, but that is one probe, not a guarantee — the
 *     gap is cheap insurance.)
 *
 *   - A fatal error breaks the retry loop immediately. Retrying a bad mail
 *     credential or an exhausted proxy pool just multiplies the damage; only
 *     transient failures earn a second attempt.
 *
 *   - The job runs on a detached context. Closing the browser (which kills the
 *     SSE stream) must not cancel work that is spending real money.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Status } from "./store.mjs";
import { ContextClient, isTransient } from "./contextai.mjs";
import { humanIdentity } from "./names.mjs";
import { serializeDevice, makeDevice } from "./device.mjs";
import { computeRealFingerprint } from "./fingerprint.mjs";
import { CaptchaSession } from "./captcha-session.mjs";
import { Semaphore, sleep, retry } from "../core/concurrency.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.registrar");

/** Standard grant for a fresh context.ai account — sizes target-mode batches. */
export const CREDITS_PER_ACCOUNT = 600;
/** Gateway pricing unit: credits per USD. */
export const CREDITS_PER_USD = 200;

/** Minimum spacing between launches, to smooth a burst into a stream. */
const LAUNCH_SPACING_MS = 400;

/**
 * Human labels for the pipeline steps, shown in the live log.
 *
 * Ordered as they occur. Emojis are load-bearing here: the Register page
 * classifies a line by its leading sentinel, so these must not collide with
 * the ✅ / ❌ / ⛔ / ⚠ used for outcomes.
 */
const STEP_LABEL = {
  mailbox: "📮 申请邮箱",
  egress: "🌐 分配出口",
  fingerprint: "🔍 生成设备指纹",
  "fingerprint-ok": "🔍 指纹就绪",
  "sign-up": "📝 提交注册",
  "sign-up-ok": "📝 账号已创建",
  captcha: "🛡 人机验证",
  "captcha-ok": "🛡 验证通过",
  otp: "📬 等待验证码",
  "otp-ok": "📬 收到验证码",
  verify: "✉ 验证邮箱",
  "sign-in": "🔑 登录",
  "sign-in-ok": "🔑 会话建立",
  bootstrap: "🏗 初始化工作区",
  "bootstrap-ok": "🏗 工作区就绪",
  "create-key": "🗝 创建 API Key",
  "create-key-ok": "🗝 Key 已签发",
  credits: "💰 查询积分",
  done: "🎉 注册完成",
};

/**
 * Render the interesting part of a step's detail payload.
 *
 * A bare step name says only "we got here". What an operator needs is the value
 * that lets them act: which mailbox is being polled, which egress is in use,
 * which key was issued, how long the captcha actually took.
 */
function stepDetail(step, detail) {
  if (!detail) return "";
  switch (step) {
    case "egress":
      return detail.via ? `via ${detail.via}` : "";
    case "mailbox":
      return detail.address ?? "";
    case "fingerprint-ok": {
      const bits = [detail.visitorId];
      if (detail.platform) bits.push(detail.platform);
      if (detail.screen) bits.push(detail.screen);
      if (detail.synthetic) bits.push("合成");
      return bits.filter(Boolean).join(" · ");
    }
    case "captcha":
      return detail.mode ? `${detail.mode}` : "";
    case "captcha-ok":
      return detail.ms ? `耗时 ${(detail.ms / 1000).toFixed(1)}s` : "";
    case "sign-up-ok":
      return detail.userId ? `user ${detail.userId}` : "";
    case "otp":
      return detail.timeoutSec ? `最长等待 ${detail.timeoutSec}s` : "";
    case "otp-ok":
      return detail.code ? `code ${detail.code}` : "";
    case "sign-in-ok":
      return detail.hasToken ? "会话令牌已获取" : "无令牌（依赖 cookie）";
    case "bootstrap-ok":
      return detail.agentId ? `agent ${String(detail.agentId).slice(0, 12)}…` : "";
    case "create-key-ok":
      return detail.key ? `${String(detail.key).slice(0, 12)}…` : "";
    case "credits":
      return detail.orgId ? `org ${String(detail.orgId).slice(0, 12)}…` : "";
    case "done": {
      const bits = [];
      if (detail.email) bits.push(detail.email);
      if (detail.credits !== undefined) bits.push(`${detail.credits} 积分`);
      if (detail.elapsedMs) bits.push(`${(detail.elapsedMs / 1000).toFixed(1)}s`);
      return bits.join(" · ");
    }
    default:
      return "";
  }
}

/**
 * Human-readable failure line.
 *
 * Errors used to be truncated to 80/160 characters, which cut the upstream's
 * JSON body off exactly where the useful part lives — a run would report
 * `sign-up: HTTP 400 — {"message":"Disposable email addres…` and leave the
 * reader guessing. This pulls out the fields that actually identify the
 * problem, and keeps the raw body when it is short enough to matter.
 *
 * @param {Error & {step?: string, status?: number, body?: string}} err
 */
function describeError(err) {
  const parts = [];
  if (err.step) parts.push(`[${err.step}]`);
  if (err.status) parts.push(`HTTP ${err.status}`);

  // Upstream errors are JSON; surface `code` and `message` explicitly rather
  // than letting a truncated blob stand in for them.
  const raw = String(err.body ?? "");
  let detail = "";
  if (raw) {
    try {
      const j = JSON.parse(raw);
      const inner = j?.json ?? j;
      const code = inner?.code ?? inner?.error?.code;
      const msg = inner?.message ?? inner?.error?.message ?? inner?.error;
      detail = [code, msg].filter(Boolean).join(": ");
    } catch { /* not JSON — fall through to the raw text */ }
    if (!detail) detail = raw.replace(/\s+/g, " ").slice(0, 300);
  }
  if (!detail) detail = err.message ?? String(err);

  parts.push(detail);
  // Network-level causes (ECONNRESET, ETIMEDOUT) hide inside `cause`, and are
  // usually the whole story for a "fetch failed".
  const cause = err.cause?.code ?? err.cause?.message;
  if (cause) parts.push(`(${cause})`);
  return parts.join(" ");
}

/** Errors that must not be retried — retrying cannot possibly help. */
class FatalError extends Error {
  constructor(message) {
    super(message);
    this.name = "FatalError";
    this.fatal = true;
  }
}

function randomPassword() {
  // Mixed classes: upstream rejects weak passwords.
  const base = randomBytes(12).toString("base64url");
  return `Aa1!${base}`;
}

/**
 * Register a single account end-to-end.
 *
 * @param {object} deps  {store, mail, proxies, config}
 * @param {(step: string, detail?: object) => void} [onStep]
 * @param {AbortSignal} [signal]
 * @returns {Promise<object>} the persisted, active account row
 */
export async function registerOne(deps, {
  onStep = () => {}, onNote = () => {}, signal, captchaSession: sharedSession = null,
} = {}) {
  const { store, mail, proxies, config } = deps;
  const step = (name, detail) => {
    onStep(name, detail);
    log.debug(`步骤: ${name}`, detail);
  };
  /** Free-form note for the live log — warnings that are not a pipeline step. */
  const onStepLog = (line) => onNote(line);

  // 1. Mailbox first: if this fails there is nothing to persist yet.
  let mailbox;
  // The identity is generated once and reused for both the address and the
  // display name. They must agree: `kimberlyroberts0920` paired with a display
  // name of `user_63dbcd` is a contradiction no real signup produces, and it
  // undid the work the human-looking address was doing.
  const identity = humanIdentity({
    taken: (lp) => store.localPartTaken(lp),
    maxLen: mail.maxLocalLen ?? 24,
  });
  try {
    mailbox = await mail.createMailbox(identity.localPart);
  } catch (err) {
    // A mail outage or bad credential will fail identically for every account —
    // fatal so the batch stops instead of burning through the whole run.
    throw new FatalError(`创建邮箱失败: ${err.message}`);
  }
  // Emitted after the call, not before: knowing WHICH mailbox a stuck
  // registration is waiting on is the whole value of the line.
  step("mailbox", { address: mailbox.address });

  // 2. Persist immediately, so a crash after this point is still visible.
  const password = config.accountPassword || randomPassword();
  const name = identity.fullName;
  let account = store.createAccount({ email: mailbox.address, password, name });

  const fail = (stage, err) => {
    store.setStatus(account.id, Status.FAILED, `${stage}: ${err.message}`.slice(0, 500));
    return err;
  };

  // 3. One egress per account: rotating mid-signup would look like a session
  //    hijack to the upstream's fraud checks.
  const { proxy, dispatcher, label } = proxies.next();
  step("egress", { via: label });

  // Real fingerprint, computed by an actual browser running the site's own
  // algorithm — canvas is genuinely rendered rather than invented. Falls back
  // to the synthetic generator when no browser is available (capsolver-only
  // hosts), since a plausible synthetic device beats no X-Visitor-Id at all.
  step("fingerprint");
  let realFp = true;
  const device = (await computeRealFingerprint({
    origin: config.baseUrl || undefined,
    headless: config.captcha?.headless ?? true,
    browserPath: config.captcha?.browserPath ?? "",
  }).catch((err) => {
    // Surfaced, not swallowed: a synthetic device still registers, but the
    // operator should know the real one could not be produced.
    onStepLog(`⚠ 真实指纹生成失败，回退合成设备: ${err.message}`);
    log.debug("真实指纹生成失败", { err: err.message });
    realFp = false;
    return null;
  })) ?? (realFp = false, makeDevice());
  step("fingerprint-ok", {
    visitorId: device.visitorId,
    platform: device.components?.platform,
    screen: Array.isArray(device.components?.screenResolution)
      ? device.components.screenResolution.join("×")
      : undefined,
    synthetic: !realFp,
  });

  // Solve browser, shared across the whole batch when the caller supplies one.
  //
  // Tokens are single-use — replaying one returns
  // `403 {"code":"VERIFICATION_FAILED"}` — so sign-up and sign-in each need
  // their own. Solving the second in a FRESH browser is what was failing:
  // measured, that launch timed out after 120s roughly 9 seconds after the
  // first succeeded, widget rendered but callback never firing. One session
  // solving twice took 3.7s then 2.7s, because the profile already carries
  // Cloudflare's clearance state.
  //
  // Reusing it ACROSS accounts too saves a ~4s launch each: a batch of 5 went
  // from 5 launches to 1. The solve browser never issues a registration
  // request — it only renders the widget — so sharing its profile does not link
  // the accounts from the upstream's point of view.
  const ownSession = sharedSession === null && config.captcha?.mode === "browser"
    ? new CaptchaSession({
      origin: config.baseUrl || "https://workspace.context.ai",
      siteKey: config.captcha.siteKey,
      headless: config.captcha.headless ?? true,
      browserPath: config.captcha.browserPath ?? "",
      timeoutMs: config.captcha.timeoutMs ?? 90_000,
      signal,
    })
    : null;
  const captchaSession = sharedSession ?? ownSession;

  const client = new ContextClient({
    dispatcher,
    device,
    captchaSession,
    powEnabled: config.powEnabled,
    captcha: config.captcha,
    // Browser-mode solving needs the proxy as a URL for --proxy-server; the
    // dispatcher above is undici-only and Chrome can't use it.
    proxyUrl: proxy?.url ?? "",
    // Lets slow sub-steps (captcha solving) show up in the live log instead of
    // looking like a hang.
    onEvent: (ev, detail) => step(ev, detail),
    signal,
    // Injectable so the whole pipeline can run against a mock upstream. Without
    // this the only way to exercise registration is to spend real credits.
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.backoffBaseMs ? { backoffBaseMs: config.backoffBaseMs, backoffMaxMs: config.backoffMaxMs } : {}),
  });

  const startedAt = Date.now();
  try {
    step("sign-up");
    const user = await client.signUp(mailbox.address, password, name);
    step("sign-up-ok", { userId: user?.id ? String(user.id).slice(0, 12) : "" });

    if (!config.skipOtp) {
      step("otp", { timeoutSec: config.otpTimeoutSec });
      const otp = await mail.waitForOtp(mailbox, {
        timeoutMs: config.otpTimeoutSec * 1000,
        signal,
      });
      step("otp-ok", { code: otp });
      step("verify");
      await client.verifyEmail(mailbox.address, otp);
    }

    step("sign-in");
    const session = await client.signIn(mailbox.address, password);
    step("sign-in-ok", { hasToken: Boolean(session?.token) });

    step("bootstrap");
    const bs = await client.bootstrap();
    step("bootstrap-ok", { agentId: bs.agentId });

    step("create-key");
    const created = await client.createApiKey(bs.agentId, config.keyName);
    step("create-key-ok", { key: created.key });

    // 4. Credits are informational — a failure here must not discard a
    //    perfectly good key that we just paid a mailbox to obtain.
    step("credits", { orgId: bs.orgId });
    let credits = CREDITS_PER_ACCOUNT;
    try {
      credits = await client.checkCredits(bs.orgId);
    } catch (err) {
      // Visible, not just in the debug log: the credits shown for this account
      // are then an assumed default rather than a measured balance.
      onStepLog(`⚠ 积分查询失败，暂记为 ${CREDITS_PER_ACCOUNT}: ${err.message}`);
      log.warn("积分查询失败（不影响注册）", { email: mailbox.address, err: err.message });
    }

    Object.assign(account, {
      user_id: user?.id ?? "",
      session_token: session?.token ?? "",
      session_cookies: client.sessionCookies(),
      // Keep the device this account registered from. Re-logging in from a
      // different machine every time is itself an anomaly.
      device: serializeDevice(client.device),
      org_id: bs.orgId,
      workspace_id: bs.workspaceId,
      agent_id: bs.agentId,
      ctx_key: created.key,
      credits,
      status: Status.ACTIVE,
      error: "",
    });
    store.updateAccount(account);
    proxies.report(proxy, true);
    step("done", { email: mailbox.address, credits, elapsedMs: Date.now() - startedAt });
    return account;
  } catch (err) {
    // Blame the egress only for transport-level trouble. A 400 from a malformed
    // payload is our bug, and cooling a healthy proxy for it would slowly
    // starve the rotation.
    proxies.report(proxy, !isTransient(err));
    throw fail(err.step ?? "register", err);
  } finally {
    // Must run on every path: the session owns a Chrome process, and leaking
    // one per account would exhaust the host during a batch.
    // Close only a session WE created. Closing a caller-supplied one would kill
    // the browser the rest of the batch is still using — every later account
    // would then fail its captcha.
    if (ownSession) await ownSession.close().catch(() => {});
  }
}

/**
 * Register `count` accounts with bounded concurrency and per-account retry.
 *
 * @param {object} deps
 * @param {number} count
 * @param {{concurrency?: number, maxRetries?: number, signal?: AbortSignal,
 *          onProgress?: Function, onLog?: Function}} [opts]
 */
export async function registerBatch(deps, count, {
  concurrency = 3,
  maxRetries = 2,
  signal,
  onProgress = () => {},
  onLog = () => {},
} = {}) {
  const sem = new Semaphore(concurrency);
  // One solve browser for the whole batch instead of one per account.
  //
  // Each account needs two tokens and tokens are single-use, so the solves
  // themselves cannot be shared — but the BROWSER can. Launching Chrome costs
  // ~4s while a solve on an already-open page takes ~3s, so a batch of 5 was
  // spending ~20s purely on launches. Measured: one page renders several
  // widgets concurrently and each returns a distinct token (3 at once in 5.8s,
  // 5 in 8.7s), so this also serves concurrent accounts.
  //
  // Safe to share: the solve browser only ever loads our widget shell and never
  // issues a registration request, so the upstream never sees it.
  const { config } = deps;
  const batchSession = config.captcha?.mode === "browser"
    ? new CaptchaSession({
      origin: config.baseUrl || "https://workspace.context.ai",
      siteKey: config.captcha.siteKey,
      headless: config.captcha.headless ?? true,
      browserPath: config.captcha.browserPath ?? "",
      timeoutMs: config.captcha.timeoutMs ?? 90_000,
      signal,
    })
    : null;
  const summary = { total: count, succeeded: 0, failed: 0 };
  let lastLaunch = 0;

  const spaceLaunch = async () => {
    const wait = lastLaunch + LAUNCH_SPACING_MS - Date.now();
    lastLaunch = Date.now() + Math.max(0, wait);
    if (wait > 0) await sleep(wait, signal);
  };

  const one = async (index) => {
    const label = `#${index + 1}/${count}`;
    try {
      const account = await retry(
        async (attempt) => {
          if (signal?.aborted) throw new FatalError("已取消");
          if (attempt > 0) onLog(`${label} 第 ${attempt + 1} 次尝试`);
          await spaceLaunch();
          return registerOne(deps, {
            signal,
            captchaSession: batchSession,
            onStep: (step, detail) => {
              onProgress({ index, label, status: "running", step, ...detail });
              // Also surface each step as a log line. Progress events only
              // move the bar, so without this the whole middle of a
              // registration is invisible — a run that stalls on, say, the
              // captcha looks identical to one stalled on the mailbox.
              const d = stepDetail(step, detail);
              onLog(`${label} ${STEP_LABEL[step] ?? step}${d ? " " + d : ""}`);
            },
            onNote: (line) => onLog(`${label} ${line}`),
          });
        },
        {
          retries: maxRetries,
          baseMs: 3000,
          maxMs: 30_000,
          signal,
          // Never retry a fatal (mail down, cancelled) — it will fail the same
          // way every time and just delays the batch finishing.
          shouldRetry: (e) => !e?.fatal && isTransient(e),
          onRetry: ({ attempt, delayMs, error }) =>
            onLog(`${label} ⚠ ${describeError(error)} → ${Math.round(delayMs / 1000)}s 后重试 [${attempt}/${maxRetries}]`),
        },
      );
      summary.succeeded++;
      onProgress({ index, label, status: "success", email: account.email, credits: account.credits });
      onLog(`${label} ✅ ${account.email} (${account.credits} 积分)`);
      return account;
    } catch (err) {
      summary.failed++;
      onProgress({ index, label, status: "failed", error: describeError(err) });
      onLog(`${label} ❌ ${describeError(err)}`);
      if (err?.fatal) throw err; // abort the whole batch
      return null;
    }
  };

  onLog(`开始注册 ${count} 个账号 (并发 ${concurrency})`);
  try {
    await Promise.all(Array.from({ length: count }, (_, i) => sem.run(() => one(i))));
  } catch (err) {
    onLog(`⛔ 批量注册中止: ${err.message}`);
  } finally {
    // Must run on every path including a fatal abort: the session owns a Chrome
    // process, and leaking one per batch would exhaust the host.
    if (batchSession) await batchSession.close().catch(() => {});
  }
  onLog(`完成: 成功 ${summary.succeeded}, 失败 ${summary.failed}`);
  return summary;
}

/**
 * A single detached registration job with live progress.
 *
 * Single-slot by design: two concurrent batches would contend for the same
 * egress pool and mail provider while each believing it owns the concurrency
 * budget. The shared slot is also what lets automatic top-up and a manual UI
 * run coexist safely — whoever holds it wins, the other backs off.
 */
export class JobRunner extends EventEmitter {
  constructor(deps) {
    super();
    this.deps = deps;
    this.state = { id: null, running: false, mode: null, total: 0, done: 0, succeeded: 0, failed: 0 };
    this.controller = null;
    /** Replay buffer so a reconnecting client can catch up mid-job. */
    this.events = [];
    this.maxEvents = 2000;
    this.seq = 0;
  }

  get running() {
    return this.state.running;
  }

  snapshot() {
    return { ...this.state };
  }

  #publish(event, data) {
    const e = { seq: this.seq++, event, data, ts: Date.now() };
    this.events.push(e);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    this.emit("event", e);
  }

  /** Buffered history — lets a late subscriber replay before going live. */
  backlog() {
    return [...this.events];
  }

  /**
   * Start a count-mode batch.
   * @returns {boolean} false if a job already holds the slot
   */
  start(count, { concurrency, maxRetries } = {}) {
    return this.#launch("count", { total: count }, (signal, hooks) =>
      registerBatch(this.deps, count, { concurrency, maxRetries, signal, ...hooks }),
    );
  }

  /**
   * Start a target-mode job: keep registering until active credits reach
   * `targetCredits`. Re-checks the live balance between rounds so failed or
   * short registrations are automatically topped up.
   */
  startTarget(targetCredits, { concurrency, maxRetries, maxRounds = 30, roundCap = 100 } = {}) {
    return this.#launch("target", { targetCredits }, async (signal, hooks) => {
      let stale = 0;
      for (let round = 1; round <= maxRounds; round++) {
        if (signal.aborted) return;
        const current = this.deps.store.stats().credits;
        this.state.currentCredits = current;
        if (current >= targetCredits) {
          hooks.onLog(`✅ 已达目标: ${current} ≥ ${targetCredits} 积分`);
          return;
        }
        const gap = targetCredits - current;
        const need = Math.min(roundCap, Math.max(1, Math.ceil(gap / CREDITS_PER_ACCOUNT)));
        this.state.total = this.state.done + need;
        hooks.onLog(`第 ${round} 轮: ${current}/${targetCredits} 积分，缺口 ${gap}，本轮注册 ${need} 个`);

        await registerBatch(this.deps, need, { concurrency, maxRetries, signal, ...hooks });

        const after = this.deps.store.stats().credits;
        if (after <= current) {
          // Two unproductive rounds means something systemic is wrong
          // (rate limited, mail dead). Continuing just burns mailboxes.
          if (++stale >= 2) {
            hooks.onLog("⚠ 连续两轮无新增积分，停止（可能持续失败或被限流）");
            return;
          }
        } else {
          stale = 0;
        }
      }
      hooks.onLog(`⚠ 达到最大轮数 ${maxRounds}，停止`);
    });
  }

  #launch(mode, extra, work) {
    if (this.state.running) return false;
    const id = randomUUID().slice(0, 8);
    this.controller = new AbortController();
    this.state = {
      id, running: true, mode, total: 0, done: 0, succeeded: 0, failed: 0,
      startedAt: Date.now(), ...extra,
    };
    this.events = [];
    this.seq = 0;
    this.#publish("start", { id, mode, ...extra });

    const hooks = {
      onProgress: (p) => {
        if (p.status === "success") { this.state.succeeded++; this.state.done++; }
        else if (p.status === "failed") { this.state.failed++; this.state.done++; }
        this.#publish("progress", p);
      },
      onLog: (line) => this.#publish("log", { line }),
    };

    // Detached on purpose: the browser closing must not cancel paid work.
    Promise.resolve(work(this.controller.signal, hooks))
      .catch((err) => {
        log.error("注册任务异常", { err });
        this.#publish("log", { line: `任务异常: ${err.message}` });
      })
      .finally(() => {
        this.state.running = false;
        this.state.endedAt = Date.now();
        this.controller = null;
        this.#publish("done", this.snapshot());
      });

    return true;
  }

  cancel() {
    this.controller?.abort();
    return this.state.running;
  }
}

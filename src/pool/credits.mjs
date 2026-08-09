/**
 * Credit refresh and account-status reconciliation.
 *
 * SAFETY INVARIANT — the whole reason this file is careful:
 *
 *   An account is marked `exhausted` ONLY on an authoritative balance read
 *   (HTTP 200 with a numeric balance). Never on a timeout, a 429, a 5xx, or a
 *   parse failure.
 *
 *   Getting this wrong is expensive and silent: a transient upstream blip would
 *   mass-retire the entire pool, `activeKeys()` would return nothing, and the
 *   relay would start 503-ing with a database full of perfectly good keys. The
 *   Go implementation documented this invariant after learning it the hard way;
 *   it is preserved here deliberately.
 *
 * Outcomes:
 *   active    — funded, usable
 *   exhausted — authoritatively below the floor; re-checked later, can revive
 *   disabled  — credentials rejected; never re-exported
 *   transient — unknown; status LEFT UNCHANGED
 *
 * Fast path: reuse the stored session cookie. A full sign-in per refresh would
 * hit the auth endpoint once per account per cycle — the exact traffic shape
 * that triggers rate limiting, and it also risks PoW challenges.
 */
import { Status } from "./store.mjs";
import { restoreDevice, serializeDevice } from "./device.mjs";
import { ContextClient, isAccountDead } from "./contextai.mjs";
import { mapLimit, sleep } from "../core/concurrency.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.credits");

export const Outcome = {
  ACTIVE: "active",
  EXHAUSTED: "exhausted",
  DISABLED: "disabled",
  TRANSIENT: "transient",
};

/**
 * Process-wide gate on sign-in attempts.
 *
 * Spacing only the FIRST attempt was not enough: the retries live inside
 * ContextClient#post, so a burst of 429s produced up to
 * `concurrency × (1 + retries)` unspaced sign-ins that kept the upstream
 * limiter permanently tripped (observed: 4-6 attempts landing in the same
 * second). Gating every attempt — retries included — is what actually lets the
 * limiter drain.
 */
const SIGNIN_SPACING_MS = 400;
let signInChain = Promise.resolve();

function spaceSignIn(signal) {
  // Serialise through a promise chain so concurrent callers queue instead of
  // all reading the same `lastSignIn` and computing the same zero wait.
  const turn = signInChain.then(() => sleep(SIGNIN_SPACING_MS, signal).catch(() => {}));
  signInChain = turn;
  return turn;
}

/**
 * Re-probe one account's balance and reconcile its status.
 *
 * @returns {Promise<{credits: number, outcome: string, error?: string}>}
 */
export async function refreshOne(deps, account, { signal } = {}) {
  const { store, proxies, config } = deps;
  if (!account.org_id) {
    // Never bootstrapped — there is no balance to read.
    return { credits: account.credits, outcome: Outcome.TRANSIENT, error: "缺少 org_id" };
  }

  const { proxy, dispatcher } = proxies.next();
  // Reuse the device the account registered from. A fresh fingerprint on every
  // refresh would make one account look like it hops machines constantly.
  const device = restoreDevice(account.device);
  const mk = (cookies) => new ContextClient({
    dispatcher, cookies, powEnabled: config.powEnabled, captcha: config.captcha, signal,
    device,
    proxyUrl: proxy?.url ?? "",
    // Gate every sign-in attempt, retries included.
    beforeAttempt: (step) => (step === "sign-in" ? spaceSignIn(signal) : undefined),
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.backoffBaseMs ? { backoffBaseMs: config.backoffBaseMs, backoffMaxMs: config.backoffMaxMs } : {}),
  });

  const settle = (credits) => {
    const floor = Math.max(1, config.minUsableCredits ?? 1);
    const outcome = credits >= floor ? Outcome.ACTIVE : Outcome.EXHAUSTED;
    store.setCredits(account.id, credits);
    // Revives an exhausted account the moment its balance returns, which is how
    // the monthly refill gets picked up without manual intervention.
    if (account.status !== outcome) store.setStatus(account.id, outcome, "");
    return { credits, outcome };
  };

  // Fast path: reuse the stored cookie — no sign-in, no captcha, no auth 429.
  //
  // This is the path that should serve almost every refresh. A sign-in now
  // costs a captcha solve (~10s, real money in capsolver mode) AND consumes the
  // account's login allowance, and the upstream limits logins per account: once
  // tripped it answers a correct password with "401 Invalid email or password",
  // which then reads as a dead account. So every avoided sign-in is worth real
  // money and avoids corrupting the account's state.
  if (account.session_cookies) {
    try {
      const credits = await mk(account.session_cookies).checkCredits(account.org_id);
      proxies.report(proxy, true);
      return settle(credits);
    } catch (err) {
      const body = String(err?.body || err?.message || "");
      // A 403 "Too many attempts" is the login limiter, NOT an expired session.
      // Falling through to sign-in there is the worst possible move: the
      // sign-in is guaranteed to fail, burns a solve, and pushes the account
      // deeper into the limiter. Treat it as transient and retry next cycle.
      const rateLimited = /too many attempts|rate.?limit/i.test(body);
      // 401 means the session cookie is genuinely no longer accepted.
      const expired = !rateLimited && (err?.status === 401 || err?.status === 403);
      if (!expired) {
        // Not the proxy's fault when the upstream is rate-limiting the
        // account — blaming the egress would cool down a working proxy.
        proxies.report(proxy, rateLimited);
        return {
          credits: account.credits,
          outcome: Outcome.TRANSIENT,
          error: rateLimited ? `登录限流，稍后重试: ${err.message}` : err.message,
        };
      }
    }
  }

  // Slow path: sign in, store the fresh cookie, then read the balance.
  try {
    // Spacing now happens per-attempt inside the client (see beforeAttempt),
    // so calling it here too would double the gap on the first try.
    const client = mk("");
    await client.signIn(account.email, account.password);
    const credits = await client.checkCredits(account.org_id);
    account.session_cookies = client.sessionCookies();
    // Persist the device too: rows predating this column get one on first
    // sign-in, and it must stick or the account keeps changing machines.
    store.updateAccount({
      ...account, credits, status: account.status, device: serializeDevice(device),
    });
    proxies.report(proxy, true);
    return settle(credits);
  } catch (err) {
    proxies.report(proxy, false);
    if (isAccountDead(err)) {
      // Delete rather than mark disabled. A dead row is not merely unusable —
      // it keeps getting picked up by every subsequent refresh, and each of
      // those attempts costs a sign-in, which costs a captcha solve. Removing
      // it is the only state that actually stops the spend.
      store.deleteAccount(account.id);
      log.warn("账号已失效，删除", {
        id: account.id, email: account.email, err: err.message.slice(0, 160),
      });
      return { credits: account.credits, outcome: Outcome.DISABLED, deleted: true, error: err.message };
    }
    // Unknown failure → status UNCHANGED. This is the invariant.
    return { credits: account.credits, outcome: Outcome.TRANSIENT, error: err.message };
  }
}

/**
 * Refresh many accounts with bounded concurrency.
 *
 * @returns {Promise<{total, active, exhausted, disabled, transient}>}
 */
export async function refreshAll(deps, accounts, { concurrency = 5, signal } = {}) {
  const tally = { total: accounts.length, active: 0, exhausted: 0, disabled: 0, transient: 0 };
  if (!accounts.length) return tally;

  const results = await mapLimit(accounts, concurrency, (a) => refreshOne(deps, a, { signal }), { signal });
  for (const r of results) {
    // mapLimit captures throws per item; an unexpected one is still "unknown",
    // so it must not change any status.
    const outcome = r?.ok ? r.value.outcome : Outcome.TRANSIENT;
    tally[outcome]++;
  }
  log.info("积分刷新完成", tally);
  return tally;
}

/**
 * Flip exhausted-but-funded accounts back to active without probing upstream.
 *
 * Repairs rows that were misjudged (e.g. marked exhausted while the floor was
 * configured higher) — cheap, local, and safe because it only ever promotes an
 * account whose stored balance already clears the floor.
 */
export function restoreFunded(store, minCredits) {
  const n = store.restoreFundedExhausted(Math.max(1, minCredits));
  if (n) log.info(`恢复 ${n} 个误判为耗尽的账号`);
  return n;
}

/**
 * Handle the relay's "this key failed" callback.
 *
 * Deliberately does NOT trust the reason string. A 401 is unambiguous, but
 * everything else gets re-probed: the relay sees one failed request, which is
 * far weaker evidence than an authoritative balance read. Trusting it would let
 * a single upstream hiccup retire a funded account.
 */
export async function reportBadKey(deps, ctxKey, reason = "") {
  const { store } = deps;
  const account = store.getAccountByKey(ctxKey);
  if (!account) return { updated: false, note: "no account owns that key" };

  if (/401|invalid|unauthorized/i.test(reason)) {
    store.deleteAccount(account.id);
    log.warn("按 relay 上报删除账号", { id: account.id, email: account.email, reason });
    return { updated: true, outcome: Outcome.DISABLED, deleted: true };
  }

  // 402 is authoritative and terminal: the upstream itself refused the request
  // for lack of credits. Delete outright rather than re-probing.
  //
  // Re-probing was actively harmful here. It signs in, which costs a captcha
  // solve (~10s, real money in capsolver mode), and the sign-in then trips the
  // upstream's PER-ACCOUNT login limiter — which answers with
  // "401 Invalid email or password" even though the password is correct
  // (verified by capturing the wire payload: sent password === stored
  // password, account created fine, next login → 403 "Too many attempts").
  // So the recheck could not confirm anything; it just burned solves and
  // mislabelled accounts.
  //
  // The stored balance is no argument against deleting: `credits` falls back to
  // CREDITS_PER_ACCOUNT (600) whenever the post-registration balance read
  // fails, so a row can read 600 while the real balance is 0. The 402 is the
  // more reliable signal.
  if (/402|credits_exhausted|no credits/i.test(reason)) {
    const removed = store.deleteAccount(account.id);
    log.warn("402 积分耗尽，删除账号", {
      id: account.id, email: account.email, credits: account.credits, removed,
    });
    return { updated: true, outcome: Outcome.DISABLED, deleted: true, credits: account.credits };
  }

  // Already written off — re-probing buys nothing and is not free. Each
  // recheck signs in, which now costs a captcha solve (~10s, and real money in
  // capsolver mode). Worse, it repeats: the relay releases the key after its
  // cooldown, picks it again, gets another 402, and reports again — so a dead
  // account burns a solve every cooldown period, forever.
  if (account.status === Status.DISABLED) {
    log.debug("跳过复查：账号已停用", { id: account.id, reason });
    return { updated: false, outcome: Outcome.DISABLED, credits: account.credits, skipped: true };
  }

  const r = await refreshOne(deps, account);
  log.info("relay 上报后复查", { id: account.id, reason, outcome: r.outcome, credits: r.credits });
  return { updated: r.outcome !== Outcome.TRANSIENT, ...r };
}

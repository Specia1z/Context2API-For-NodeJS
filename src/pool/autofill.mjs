/**
 * Automatic pool top-up.
 *
 * When usable credits fall below a low-water mark, register accounts until they
 * reach a high-water mark. The mechanism is thin — JobRunner.startTarget
 * already does gap-sized batch registration with re-check rounds and stall
 * detection. This is the trigger plus the safety gates around it.
 *
 * Gates, short-circuited in order:
 *
 *   enabled? → in window? → not backing off? → daily budget left? → below water?
 *
 * Two decisions worth understanding:
 *
 *   1. It runs AFTER a credit refresh, not on its own timer. The water level is
 *      read from `accounts.credits`, which only the refresh cycle updates. An
 *      independent ticker would routinely decide against a balance up to a full
 *      refresh interval stale — under load, that means noticing the pool is
 *      empty long after it actually emptied.
 *
 *   2. It shares the single-slot JobRunner with the web UI. A manual job in
 *      flight makes `startTarget` return false and this run simply skips, so
 *      the two can never register concurrently and double-spend the egress
 *      pool and mail quota.
 */
import { inWindow } from "../core/config.mjs";
import { CREDITS_PER_ACCOUNT } from "./registrar.mjs";
import { createLogger } from "../core/logger.mjs";

const log = createLogger("pool.autofill");

/** Why a check declined to act. Surfaced so "idle" is distinguishable from "blocked". */
export const Skip = {
  NONE: "",
  DISABLED: "disabled",
  WINDOW: "window",
  BACKOFF: "backoff",
  DAILY_CAP: "daily_cap",
  ABOVE_WATER: "above_water",
  JOB_RUNNING: "job_running",
  ERROR: "error",
};

export class Autofiller {
  /**
   * @param {{store: object, jobs: import('./registrar.mjs').JobRunner}} deps
   * @param {object} cfg  config.autofill
   */
  constructor({ store, jobs }, cfg) {
    this.store = store;
    this.jobs = jobs;
    this.cfg = cfg;
    this.consecutiveFailures = 0;
    this.backoffUntil = 0;
    this.lastCheck = 0;
    this.lastSkip = Skip.NONE;
    this.lastStarted = 0;
    this.lastTarget = 0;
  }

  /** Replace the policy at runtime; clears any penalty earned by the old one. */
  setConfig(cfg) {
    this.cfg = cfg;
    this.consecutiveFailures = 0;
    this.backoffUntil = 0;
  }

  /**
   * Evaluate the gates and start a top-up if warranted.
   * Non-blocking: the job runs detached.
   * @returns {string} a Skip reason (Skip.NONE if a job started)
   */
  check({ concurrency, maxRetries } = {}) {
    this.lastCheck = Date.now();
    const record = (r) => ((this.lastSkip = r), r);
    const c = this.cfg;

    if (!c.enabled) return record(Skip.DISABLED);
    if (!inWindow(c.window)) return record(Skip.WINDOW);
    if (Date.now() < this.backoffUntil) {
      log.debug("退避中，跳过", {
        remainingMin: Math.ceil((this.backoffUntil - Date.now()) / 60_000),
        failures: this.consecutiveFailures,
      });
      return record(Skip.BACKOFF);
    }

    let current;
    try {
      current = this.store.stats().credits;
    } catch (err) {
      log.error("读取积分失败", { err });
      return record(Skip.ERROR);
    }
    if (current >= c.minCredits) return record(Skip.ABOVE_WATER);

    // Budget: how many accounts may be created right now.
    let allowed = c.maxPerRun;
    if (c.dailyCap > 0) {
      const since = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
      let used;
      try {
        used = this.store.countCreatedSince(since);
      } catch (err) {
        log.error("读取今日注册数失败", { err });
        return record(Skip.ERROR);
      }
      const remaining = c.dailyCap - used;
      if (remaining <= 0) {
        log.warn("已达每日上限，暂停补号", { cap: c.dailyCap, used24h: used });
        return record(Skip.DAILY_CAP);
      }
      if (allowed <= 0 || remaining < allowed) allowed = remaining;
    }

    // Translate the account budget into a credit target. Capping the TARGET is
    // how the per-run limit is enforced without changing startTarget's contract.
    let target = c.targetCredits;
    if (allowed > 0) target = Math.min(target, current + allowed * CREDITS_PER_ACCOUNT);
    if (target <= current) return record(Skip.DAILY_CAP);

    const need = Math.ceil((target - current) / CREDITS_PER_ACCOUNT);
    log.info("触发自动补号", { current, min: c.minCredits, target, accounts: need });

    if (!this.jobs.startTarget(target, { concurrency, maxRetries })) {
      log.info("已有任务在运行，本轮跳过");
      return record(Skip.JOB_RUNNING);
    }

    this.lastStarted = Date.now();
    this.lastTarget = target;
    this.#watch(current, target);
    return record(Skip.NONE);
  }

  /**
   * Settle the run's outcome once the job ends.
   *
   * Judged on the CREDIT DELTA, not on the job "completing": a job can finish
   * cleanly with every registration having failed. Only real credits count as
   * progress.
   */
  #watch(before, target) {
    const onEvent = (e) => {
      if (e.event !== "done") return;
      this.jobs.off("event", onEvent);
      let after;
      try {
        after = this.store.stats().credits;
      } catch {
        return;
      }
      if (after > before) {
        if (this.consecutiveFailures) log.info("恢复正常，重置退避");
        this.consecutiveFailures = 0;
        this.backoffUntil = 0;
        log.info("补号完成", { before, after, target });
        return;
      }
      // No gain: likely rate-limited, mail down, or registration broken.
      this.consecutiveFailures++;
      const base = this.cfg.backoffBaseMin;
      const waitMin = Math.min(this.cfg.backoffMaxMin, base * 2 ** (this.consecutiveFailures - 1));
      this.backoffUntil = Date.now() + waitMin * 60_000;
      log.warn("本轮无新增积分，退避", { failures: this.consecutiveFailures, waitMin });
    };
    this.jobs.on("event", onEvent);
  }

  /** Live snapshot for the API/UI — shows WHY nothing is being registered. */
  status() {
    const c = this.cfg;
    let current = 0;
    let registeredToday = 0;
    try {
      current = this.store.stats().credits;
      const since = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
      registeredToday = this.store.countCreatedSince(since);
    } catch { /* status must never throw */ }

    return {
      enabled: c.enabled,
      minCredits: c.minCredits,
      targetCredits: c.targetCredits,
      dailyCap: c.dailyCap,
      maxPerRun: c.maxPerRun,
      window: c.window?.raw || "",
      inWindow: inWindow(c.window),
      currentCredits: current,
      registeredToday,
      lastCheck: this.lastCheck || null,
      lastSkip: this.lastSkip,
      lastStarted: this.lastStarted || null,
      lastTarget: this.lastTarget || null,
      consecutiveFailures: this.consecutiveFailures,
      backoffUntil: this.backoffUntil || null,
    };
  }

  describe() {
    const c = this.cfg;
    if (!c.enabled) return "未启用";
    return `低于 ${c.minCredits} 补到 ${c.targetCredits} | 单次≤${c.maxPerRun} | 每日≤${c.dailyCap} | ${c.window?.raw || "全天"}`;
  }
}

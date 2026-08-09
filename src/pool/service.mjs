/**
 * Pool service: wires storage, egress, registration, credits and autofill into
 * one object with a lifecycle, plus the background tickers.
 *
 * Having a single owner for construction and shutdown is what keeps this
 * maintainable: every dependency is assembled in one place, and `stop()` is
 * guaranteed to tear down everything it started. Timers created ad-hoc across
 * modules are how a process ends up refusing to exit.
 *
 * The autofill check is deliberately chained to the credit refresh rather than
 * given its own timer — see the note on `#startTickers`.
 */
import { Store, Status, maskKey } from "./store.mjs";
import { PoolView } from "./view.mjs";
import { ProxyPool } from "./proxy.mjs";
import { createMailProvider } from "./mail.mjs";
import { JobRunner } from "./registrar.mjs";
import { refreshAll, reportBadKey } from "./credits.mjs";
import { Autofiller } from "./autofill.mjs";
import { createPoolRouter } from "./api.mjs";
import { findBrowser } from "./captcha-browser.mjs";
import { shutdown as powShutdown } from "./pow.mjs";
import { createLogger } from "../core/logger.mjs";
import { getCacheSettings, setCacheSettings } from "../config.mjs";
import { parseTimeWindow } from "../core/config.mjs";

const log = createLogger("pool");

/** Settings that may be overridden at runtime and persisted in the DB. */
const SETTING_KEYS = [
  "registrar.mail.provider", "registrar.mail.baseUrl", "registrar.mail.adminAuth",
  "registrar.mail.apiKey", "registrar.mail.domain", "registrar.mail.expiresIn",
  "registrar.concurrency", "registrar.keyName", "registrar.accountPassword",
  "registrar.otpTimeoutSec", "registrar.skipOtp", "registrar.maxRetries",
  "registrar.powEnabled",
  // Cloudflare Turnstile. The API key belongs here with the other secrets so
  // it can be set from the UI without a file edit + restart.
  "registrar.captcha.mode", "registrar.captcha.apiKey", "registrar.captcha.siteKey",
  "registrar.captcha.timeoutMs", "registrar.captcha.headless",
  "registrar.captcha.browserPath",
  // Relay-side prompt caching. Persisted here because this is the only DB in
  // the process and the WebUI that edits it is served by the pool; the relay
  // itself (src/config.mjs) remains the source of truth at request time.
  "relay.cache.mode", "relay.cache.ttlStable", "relay.cache.ttlTail",
  "relay.cache.autoTtl",
  // Autofill policy. The WebUI writes these through PUT /api/autofill, which
  // used to call Autofiller#setConfig — an in-memory assignment only, so every
  // change was silently lost on restart and the pool quietly reverted to the
  // .env defaults (enabled=false being the one that actually hurts: automation
  // just stops).
  "autofill.enabled", "autofill.minCredits", "autofill.targetCredits",
  "autofill.dailyCap", "autofill.maxPerRun", "autofill.window",
  // Proxy rotation on/off. Same problem: ProxyPool#setEnabled only flipped a
  // field. The proxy LIST is already persisted (it lives in the proxies table);
  // only this toggle was volatile.
  "proxy.enabled",
];

export class PoolService {
  /** @param {import('../core/config.mjs').config} config */
  constructor(config) {
    this.config = config;
    this.timers = [];
    this.started = false;

    this.store = new Store(config.pool.dbPath);
    this.view = new PoolView(this.store, {
      minCredits: config.keys.minUsableCredits,
      ttlMs: config.cache.snapshotTtlMs,
    });

    this.proxies = new ProxyPool(this.store, {
      enabled: config.proxy.enabled,
      cooldownSec: config.proxy.cooldownSec,
      maxCooldownSec: config.proxy.maxCooldownSec,
      maxFailures: config.proxy.maxFailures,
      log: (m) => log.info(m),
    });
    if (config.proxy.list.length) {
      try {
        this.proxies.replaceAll(config.proxy.list);
      } catch (err) {
        // A bad proxy URL must not prevent boot — the pool degrades to direct.
        log.error("代理池配置无效，已退回直连", { err });
        this.proxies.setEnabled(false);
      }
    }

    // Runtime-editable settings live in the DB and OVERRIDE the .env values.
    //
    // Mail credentials are the main reason: registration is unusable without
    // them, and requiring a file edit + restart to fix a typo is a poor loop
    // for the one setting most likely to be wrong on a fresh install.
    // Precedence is DB > .env so a UI change wins and survives a restart.
    this.settings = {
      registrar: {
        ...config.registrar,
        mail: { ...config.registrar.mail },
        captcha: { ...config.registrar.captcha },
      },
    };
    // Relay cache settings are owned by src/config.mjs (it applies them per
    // request); this node is only the persistence mirror, seeded from the live
    // values so #loadPersistedSettings can type-coerce against them.
    this.settings.relay = { cache: getCacheSettings() };
    // Autofill + proxy toggle: seeded from .env so the loader has a typed
    // shape to coerce against, then overridden by anything in the DB.
    this.settings.autofill = { ...config.autofill };
    this.settings.proxy = { enabled: config.proxy.enabled };
    this.#loadPersistedSettings();
    // Hand whatever the DB overrode back to the relay — otherwise a mode chosen
    // in the UI would be forgotten on restart.
    setCacheSettings(this.settings.relay.cache);
    // The proxy pool was constructed above from the .env value, so a persisted
    // toggle has to be applied to the live object after loading.
    this.proxies.setEnabled(this.settings.proxy.enabled);

    // Mail is optional: the pool still serves keys and refreshes credits
    // without it; only registration needs a mailbox source.
    this.mail = null;
    this.mailError = "";
    this.#buildMail();

    /** Shared dependency bundle passed to the functional modules. */
    this.deps = {
      store: this.store,
      view: this.view,
      proxies: this.proxies,
      mail: this.mail,
      config: {
        ...this.settings.registrar,
        minUsableCredits: config.keys.minUsableCredits,
      },
    };

    this.jobs = new JobRunner(this.deps);
    // Built from the merged settings, not raw config.autofill, so a policy
    // saved in the UI is in force from the first tick after a restart.
    this.autofill = new Autofiller({ store: this.store, jobs: this.jobs }, this.settings.autofill);
  }

  /**
   * Persist an autofill policy and apply it to the live Autofiller.
   *
   * Routed through here rather than calling Autofiller#setConfig directly from
   * the API layer: setConfig only assigns a field, which is why every change
   * used to vanish on restart.
   */
  saveAutofill(cfg) {
    const next = { ...this.settings.autofill, ...cfg };
    // `window` arrives from the UI as a plain "HH:MM-HH:MM" string but must be
    // held as the parsed {ok,start,end,raw} shape — inWindow() checks `.ok`, so
    // a bare string reads as "no window" and silently disables the schedule.
    if (cfg.window !== undefined) {
      next.window = typeof cfg.window === "string" ? parseTimeWindow(cfg.window) : cfg.window;
    }
    this.settings.autofill = next;

    for (const k of ["enabled", "minCredits", "targetCredits", "dailyCap", "maxPerRun"]) {
      if (next[k] !== undefined) this.store.setSetting(`cfg.autofill.${k}`, String(next[k]));
    }
    // Stored as the raw string so the DB stays human-readable and reloads
    // through the same parser.
    this.store.setSetting("cfg.autofill.window", next.window?.raw ?? "");

    this.autofill.setConfig(next);
    return this.autofill.status();
  }

  /** Persist the proxy-rotation toggle and apply it to the live pool. */
  saveProxyEnabled(on) {
    this.settings.proxy.enabled = !!on;
    this.store.setSetting("cfg.proxy.enabled", String(!!on));
    this.proxies.setEnabled(!!on);
  }

  /**
   * Settings persisted in the DB, stored flat as `registrar.mail.baseUrl` etc.
   * A flat key space keeps the schema unchanged and makes partial updates
   * trivial — only the fields a user actually edited are written.
   */
  #loadPersistedSettings() {
    const apply = (path, raw) => {
      const parts = path.split(".");
      let node = this.settings;
      for (const p of parts.slice(0, -1)) {
        if (!node[p]) return;
        node = node[p];
      }
      const leaf = parts.at(-1);
      const current = node[leaf];
      // Coerce back to the type the config loader produced, so a stored "3"
      // does not silently become the string "3" for a numeric setting.
      //
      // The autofill window is the one field stored as a string but held as a
      // parsed object; run it back through the same parser rather than letting
      // the generic string branch overwrite the object with text.
      if (path === "autofill.window") {
        node[leaf] = parseTimeWindow(raw);
      } else if (typeof current === "number") {
        const n = Number(raw);
        if (Number.isFinite(n)) node[leaf] = n;
      } else if (typeof current === "boolean") {
        node[leaf] = raw === "true" || raw === "1";
      } else {
        node[leaf] = raw;
      }
    };
    for (const key of SETTING_KEYS) {
      const raw = this.store.getSetting(`cfg.${key}`);
      if (raw !== null) apply(key, raw);
    }
  }

  /** (Re)create the mail provider from current settings. Never throws. */
  #buildMail() {
    try {
      this.mail = createMailProvider(this.settings.registrar.mail);
      this.mailError = "";
    } catch (err) {
      this.mail = null;
      this.mailError = err.message;
      log.warn("邮箱服务未配置，注册功能不可用", { reason: err.message });
    }
    // deps is shared by reference with JobRunner, so mutating it in place is
    // what makes a hot reload visible to an already-constructed runner.
    if (this.deps) this.deps.mail = this.mail;
  }

  /** Current settings with secrets masked — safe for the API. */
  settingsView() {
    const m = this.settings.registrar.mail;
    const mask = (v) => (v ? "********" : "");
    return {
      mail: {
        provider: m.provider,
        baseUrl: m.baseUrl,
        domain: m.domain,
        expiresIn: m.expiresIn,
        adminAuth: mask(m.adminAuth),
        apiKey: mask(m.apiKey),
        adminAuthSet: Boolean(m.adminAuth),
        apiKeySet: Boolean(m.apiKey),
      },
      registrar: {
        concurrency: this.settings.registrar.concurrency,
        keyName: this.settings.registrar.keyName,
        accountPassword: mask(this.settings.registrar.accountPassword),
        accountPasswordSet: Boolean(this.settings.registrar.accountPassword),
        otpTimeoutSec: this.settings.registrar.otpTimeoutSec,
        skipOtp: this.settings.registrar.skipOtp,
        maxRetries: this.settings.registrar.maxRetries,
        powEnabled: this.settings.registrar.powEnabled,
        captcha: {
          mode: this.settings.registrar.captcha.mode,
          // Masked — the raw key must never leave the server.
          apiKey: mask(this.settings.registrar.captcha.apiKey),
          apiKeySet: Boolean(this.settings.registrar.captcha.apiKey),
          siteKey: this.settings.registrar.captcha.siteKey,
          timeoutMs: this.settings.registrar.captcha.timeoutMs,
          headless: this.settings.registrar.captcha.headless,
          browserPath: this.settings.registrar.captcha.browserPath,
          // Lets the UI warn before a browser-mode run fails at signup time.
          browserFound: Boolean(findBrowser(this.settings.registrar.captcha.browserPath)),
        },
      },
      status: {
        mailReady: Boolean(this.mail),
        mailDescribe: this.mail?.describe?.() ?? "",
        mailError: this.mailError,
      },
      // Live values straight from the relay, not this.settings — the relay is
      // authoritative and may have been changed by something other than the UI.
      cache: getCacheSettings(),
    };
  }

  /**
   * Apply a partial settings patch, persist it, and hot-reload the mail
   * provider. Returns the new masked view.
   *
   * A blank secret means "keep the existing value" — the UI only ever receives
   * masked placeholders, so treating a blank field as "clear it" would wipe
   * credentials every time someone edited an unrelated field.
   */
  updateSettings(patch = {}) {
    const s = this.settings.registrar;
    const set = (path, value) => {
      const parts = path.split(".");
      let node = this.settings;
      for (const p of parts.slice(0, -1)) node = node[p];
      node[parts.at(-1)] = value;
      this.store.setSetting(`cfg.${path}`, String(value));
    };

    const mailPatch = patch.mail ?? {};
    for (const [field, path] of [
      ["provider", "registrar.mail.provider"],
      ["baseUrl", "registrar.mail.baseUrl"],
      ["domain", "registrar.mail.domain"],
    ]) {
      if (typeof mailPatch[field] === "string") set(path, mailPatch[field].trim());
    }
    if (mailPatch.expiresIn !== undefined) {
      set("registrar.mail.expiresIn", Math.max(0, Number(mailPatch.expiresIn) || 0));
    }
    // Secrets: only overwrite when a real value was typed.
    for (const [field, path] of [
      ["adminAuth", "registrar.mail.adminAuth"],
      ["apiKey", "registrar.mail.apiKey"],
    ]) {
      const v = mailPatch[field];
      if (typeof v === "string" && v && !/^\*+$/.test(v)) set(path, v);
    }

    const rp = patch.registrar ?? {};
    if (rp.concurrency !== undefined) {
      set("registrar.concurrency", Math.max(1, Math.min(50, Number(rp.concurrency) || 1)));
    }
    if (typeof rp.keyName === "string" && rp.keyName.trim()) set("registrar.keyName", rp.keyName.trim());
    if (rp.otpTimeoutSec !== undefined) {
      set("registrar.otpTimeoutSec", Math.max(10, Math.min(600, Number(rp.otpTimeoutSec) || 120)));
    }
    if (typeof rp.skipOtp === "boolean") set("registrar.skipOtp", rp.skipOtp);
    if (rp.maxRetries !== undefined) {
      set("registrar.maxRetries", Math.max(0, Math.min(10, Number(rp.maxRetries) || 0)));
    }
    if (typeof rp.powEnabled === "boolean") set("registrar.powEnabled", rp.powEnabled);

    // Turnstile solving.
    const cap = rp.captcha;
    if (cap && typeof cap === "object") {
      if (["capsolver", "browser", "off"].includes(cap.mode)) {
        set("registrar.captcha.mode", cap.mode);
      }
      // Same blank-means-keep rule as the other secrets: the UI only ever sees
      // a masked placeholder, so treating blank as "clear" would wipe the key
      // whenever an unrelated field is edited.
      if (typeof cap.apiKey === "string" && cap.apiKey && !/^\*+$/.test(cap.apiKey)) {
        set("registrar.captcha.apiKey", cap.apiKey);
      }
      if (typeof cap.siteKey === "string") set("registrar.captcha.siteKey", cap.siteKey.trim());
      if (cap.timeoutMs !== undefined) {
        set("registrar.captcha.timeoutMs",
          Math.max(10_000, Math.min(300_000, Number(cap.timeoutMs) || 120_000)));
      }
      if (typeof cap.headless === "boolean") set("registrar.captcha.headless", cap.headless);
      if (typeof cap.browserPath === "string") {
        set("registrar.captcha.browserPath", cap.browserPath.trim());
      }
    }
    if (typeof rp.accountPassword === "string" && rp.accountPassword && !/^\*+$/.test(rp.accountPassword)) {
      set("registrar.accountPassword", rp.accountPassword);
    }

    // Prompt caching. Validation lives in setCacheSettings (it ignores unknown
    // values rather than throwing), so persist only what it actually accepted —
    // writing the raw patch would let a bad value survive a restart and diverge
    // from the running config.
    if (patch.cache && typeof patch.cache === "object") {
      const applied = setCacheSettings(patch.cache);
      for (const [field, value] of Object.entries(applied)) {
        set(`relay.cache.${field}`, value);
      }
    }

    // Push the new values into the bundle the JobRunner already holds.
    Object.assign(this.deps.config, s, { minUsableCredits: this.config.keys.minUsableCredits });
    this.#buildMail();
    return this.settingsView();
  }

  /**
   * Verify the mail settings by actually creating a mailbox.
   *
   * A config-shape check would pass on a wrong password or an unreachable host,
   * which is exactly the failure people need to catch here — so this performs a
   * real round trip against the configured provider.
   */
  async testMail(overrides = {}) {
    const cfg = { ...this.settings.registrar.mail };
    for (const [k, v] of Object.entries(overrides)) {
      if (typeof v === "string" && /^\*+$/.test(v)) continue; // masked placeholder
      if (v !== undefined && v !== "") cfg[k] = v;
    }
    const started = Date.now();
    try {
      const provider = createMailProvider(cfg);
      const box = await provider.createMailbox();
      return {
        ok: true,
        address: box.address,
        describe: provider.describe(),
        ms: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, error: err.message, ms: Date.now() - started };
    }
  }

  /** Express router to mount under /api. */
  router() {
    return createPoolRouter({
      store: this.store,
      view: this.view,
      jobs: this.jobs,
      autofill: this.autofill,
      proxies: this.proxies,
      config: this.config,
      deps: this.deps,
      service: this,
    });
  }

  // ---------- in-process API (used by EmbeddedBackend) ----------
  //
  // These are the same operations the HTTP routes expose, minus the transport.
  // Keeping them as service methods rather than reaching into internals from
  // the relay keeps one owner for the logic: the route handler and the embedded
  // caller cannot drift apart.

  /**
   * Handle a key that failed during a real request.
   *
   * Same policy as the HTTP route: an unambiguous 401 disables immediately,
   * anything vaguer is re-probed rather than trusted.
   */
  async reportBadKey(key, reason) {
    return reportBadKey(this.deps, key, reason);
  }

  /**
   * Ingest a usage snapshot from the relay.
   *
   * In embedded mode the masked→account join happens here against live data,
   * so there is no window in which the relay's mask function and the pool's
   * could disagree.
   */
  ingestUsage({ per_key: perKey = {}, total = {} }) {
    const byMask = new Map(
      this.store.listAccounts(Status.ACTIVE)
        .filter((a) => a.ctx_key)
        .map((a) => [maskKey(a.ctx_key), a.id]),
    );
    const rows = Object.entries(perKey).map(([maskedKey, u]) => ({
      maskedKey, accountId: byMask.get(maskedKey) ?? null, ...u,
    }));
    if (rows.length) this.store.upsertKeyUsage(rows);
    this.store.insertUsageSample({ ...total, costUsd: this.store.sumCostUsd() });
    return { ok: true, keys: rows.length };
  }

  start() {
    if (this.started) return this;
    this.started = true;
    this.view.warm();
    this.#startTickers();
    log.info("号池已启动", {
      db: this.config.pool.dbPath,
      accounts: this.view.stats().total,
      credits: this.view.stats().credits,
      egress: this.proxies.describe(),
      mail: this.mail?.describe?.() ?? "未配置",
      autofill: this.autofill.describe(),
    });
    return this;
  }

  #every(ms, fn, name) {
    if (ms <= 0) return;
    const t = setInterval(() => {
      Promise.resolve(fn()).catch((err) => log.error(`${name} 任务失败`, { err }));
    }, ms);
    // unref: a background ticker must never keep the process alive on shutdown.
    t.unref();
    this.timers.push(t);
  }

  #startTickers() {
    const { pool, cache, proxy, registrar } = this.config;

    // Keep the hot snapshot warm so no single request pays the reload cost.
    this.#every(Math.max(1000, cache.snapshotTtlMs), () => this.view.warm(), "snapshot");

    // Credit refresh, then autofill on its coattails.
    this.#every(pool.creditRefreshMin * 60_000, async () => {
      const accounts = this.store.listForRefresh();
      if (accounts.length) {
        log.info(`定时刷新 ${accounts.length} 个账号积分…`);
        await refreshAll(this.deps, accounts, { concurrency: 5 });
        this.view.views.invalidate();
      }
      // Evaluated HERE, not on an independent timer: the water level comes from
      // `accounts.credits`, which only this refresh updates. A separate ticker
      // would routinely decide against a balance up to a full interval stale,
      // i.e. notice an empty pool long after it emptied. Runs even when the
      // list was empty — an empty pool is exactly when top-up matters most.
      this.autofill.check({
        concurrency: registrar.concurrency,
        maxRetries: registrar.maxRetries,
      });
    }, "credit-refresh");

    // Exhausted-only re-check, to catch the monthly refill sooner than a full
    // refresh would.
    this.#every(pool.reviveMin * 60_000, async () => {
      const exhausted = this.store.listAccounts("exhausted");
      if (!exhausted.length) return;
      log.info(`复查 ${exhausted.length} 个耗尽账号（月度重置检测）…`);
      const out = await refreshAll(this.deps, exhausted, { concurrency: 5 });
      if (out.active) log.info(`✅ 复活 ${out.active} 个账号`);
      this.view.views.invalidate();
    }, "revive");

    this.#every(proxy.checkIntervalMin * 60_000, () => this.proxies.checkAll(), "proxy-check");

    // Purge rows that can never serve a request again.
    //
    // Scoped deliberately to `failed` and `pending`: those never obtained a
    // usable key, so nothing is lost. `disabled` is NOT swept — many of those
    // rows are healthy accounts mislabelled by the upstream's per-account login
    // limiter, which answers a correct password with
    // "401 Invalid email or password" (verified on the wire). Deleting them
    // would throw away working keys, so they stay until that is fixed.
    // Accounts genuinely out of credits are removed at the point of the 402
    // instead — see reportBadKey.
    this.#every(pool.cleanupMin * 60_000, () => {
      const failed = this.store.deleteByStatus(Status.FAILED);
      const pending = this.store.deleteByStatus(Status.PENDING);
      const n = failed + pending;
      if (n) {
        log.info(`清理无效账号 ${n} 个`, { failed, pending });
        this.view.views.invalidate();
      }
    }, "cleanup");
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.jobs.cancel();
    await this.proxies.close();
    await powShutdown();
    this.store.close();
    this.started = false;
    log.info("号池已停止");
  }
}

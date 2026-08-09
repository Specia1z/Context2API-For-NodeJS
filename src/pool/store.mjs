/**
 * Account-pool persistence on `node:sqlite` (Node 24 built-in — no native deps,
 * no compilation, nothing to ship).
 *
 * Schema notes vs. the Go implementation this replaces:
 *
 *   - `last_used_at` is NEW. The old pool had no way to answer "which key has
 *     been idle longest", which made LRU rotation impossible and left no signal
 *     for diagnosing a key that silently stopped being dispatched.
 *
 *   - `proxies` is NEW: the proxy pool is persisted with health state instead of
 *     living in a comma-separated settings string that lost every check result
 *     on restart.
 *
 *   - `key_usage` keeps the masked-key join for backward compatibility during
 *     migration, but `account_id` is now stored alongside it. Joining usage to
 *     accounts by re-deriving a masked string in two languages was fragile: the
 *     Go `MaskKey` and the JS `maskKey` had to stay byte-identical forever or
 *     rows silently stopped matching.
 */
import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

/** Account lifecycle states. */
export const Status = {
  PENDING: "pending", // row created, registration not finished
  ACTIVE: "active", // has a working ctx_ key
  FAILED: "failed", // registration failed
  DISABLED: "disabled", // dead credentials; never re-exported
  EXHAUSTED: "exhausted", // out of credits; re-checked, can revive
};

/** Proxy health states. */
export const ProxyState = {
  UNKNOWN: "unknown", // never checked
  ALIVE: "alive",
  DEAD: "dead",
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  email           TEXT NOT NULL UNIQUE,
  password        TEXT NOT NULL,
  name            TEXT NOT NULL DEFAULT '',
  user_id         TEXT NOT NULL DEFAULT '',
  session_token   TEXT NOT NULL DEFAULT '',
  session_cookies TEXT NOT NULL DEFAULT '',
  org_id          TEXT NOT NULL DEFAULT '',
  workspace_id    TEXT NOT NULL DEFAULT '',
  agent_id        TEXT NOT NULL DEFAULT '',
  ctx_key         TEXT NOT NULL DEFAULT '',
  task_key        TEXT NOT NULL DEFAULT '',
  credits         INTEGER NOT NULL DEFAULT 0,
  models          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending',
  error           TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_accounts_status  ON accounts(status);
CREATE INDEX IF NOT EXISTS idx_accounts_ctx_key ON accounts(ctx_key);
CREATE INDEX IF NOT EXISTS idx_accounts_created ON accounts(created_at);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS key_usage (
  masked_key         TEXT PRIMARY KEY,
  account_id         INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  requests           INTEGER NOT NULL DEFAULT 0,
  prompt_tokens      INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  total_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  credits_spent      REAL NOT NULL DEFAULT 0,
  credits_left       REAL NOT NULL DEFAULT 0,
  cost_usd           REAL NOT NULL DEFAULT 0,
  cost_usd_seen      REAL NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS usage_samples (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                 TEXT NOT NULL DEFAULT (datetime('now')),
  requests           INTEGER NOT NULL DEFAULT 0,
  prompt_tokens      INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  total_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  credits_spent      REAL NOT NULL DEFAULT 0,
  cost_usd           REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_samples_ts ON usage_samples(ts);

CREATE TABLE IF NOT EXISTS proxies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  url           TEXT NOT NULL UNIQUE,
  state         TEXT NOT NULL DEFAULT 'unknown',
  exit_ip       TEXT NOT NULL DEFAULT '',
  latency_ms    INTEGER,
  last_check_at TEXT,
  last_error    TEXT NOT NULL DEFAULT '',
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_proxies_state ON proxies(state);
`;

/**
 * Mask a ctx_ key for display/telemetry: first 12 chars + last 4.
 *
 * MUST stay identical to the relay's maskKey — usage rows are keyed by this
 * string. (The new schema also stores account_id so a future drift degrades to
 * a cosmetic issue rather than silently orphaning every usage row.)
 */
export function maskKey(key) {
  if (!key) return "";
  if (key.length <= 16) return key;
  return key.slice(0, 12) + "…" + key.slice(-4);
}

export class Store {
  /** @param {string} path SQLite file path ("" / ":memory:" for an ephemeral DB) */
  constructor(path) {
    if (path && path !== ":memory:") {
      const dir = dirname(path);
      if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(path || ":memory:");
    // WAL keeps readers (the relay pulling keys) from blocking the writer
    // (registration). busy_timeout absorbs the brief lock contention that
    // remains when a batch registration commits.
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.#migrate();

    /**
     * Mutation listeners.
     *
     * The store announces its own writes instead of relying on callers to
     * remember which caches a mutation affects. Requiring every write path to
     * invalidate manually is a bug factory: registration, credit refresh and
     * the relay's bad-key callback all write from different modules, and any
     * one of them forgetting leaves the key list silently stale — the pool
     * looks empty (or full) for as long as the TTL.
     *
     * @type {Set<() => void>}
     */
    this._listeners = new Set();
  }

  /**
   * Additive migrations for databases created by an earlier version.
   *
   * CREATE TABLE IF NOT EXISTS silently does nothing when the table already
   * exists, so a new column never appears on an upgraded install — the queries
   * that reference it then fail at runtime rather than at startup.
   */
  #migrate() {
    const columns = new Set(
      this.db.prepare("PRAGMA table_info(proxies)").all().map((c) => c.name),
    );
    if (!columns.has("consecutive_failures")) {
      this.db.exec("ALTER TABLE proxies ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0");
    }

    // Device fingerprint, stored as JSON. Persisted so an account keeps the
    // machine it registered from: the upstream stamps X-Visitor-Id on every
    // request, and an account whose device changes on each login is an anomaly
    // in its own right. Empty for rows created before this column existed —
    // those get a fresh device, which is the best we can do retroactively.
    const acct = new Set(
      this.db.prepare("PRAGMA table_info(accounts)").all().map((c) => c.name),
    );
    if (!acct.has("device")) {
      this.db.exec("ALTER TABLE accounts ADD COLUMN device TEXT NOT NULL DEFAULT ''");
    }
  }

  /** Subscribe to account mutations. Returns an unsubscribe function. */
  onMutate(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  /** @private Notify listeners that account data changed. */
  _changed() {
    for (const fn of this._listeners) {
      try {
        fn();
      } catch {
        // A broken listener must never fail the write that triggered it.
      }
    }
  }

  close() {
    this.db.close();
  }

  // ---------- settings ----------

  getSetting(key, def = null) {
    const r = this.db.prepare("SELECT value FROM settings WHERE key=?").get(key);
    return r ? r.value : def;
  }

  setSetting(key, value) {
    this.db
      .prepare(
        `INSERT INTO settings (key,value) VALUES (?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(key, String(value));
  }

  // ---------- accounts ----------

  createAccount({ email, password, name = "" }) {
    const info = this.db
      .prepare("INSERT INTO accounts (email,password,name) VALUES (?,?,?)")
      .run(email, password, name);
    this._changed();
    return this.getAccount(Number(info.lastInsertRowid));
  }

  getAccount(id) {
    return this.db.prepare("SELECT * FROM accounts WHERE id=?").get(id) ?? null;
  }

  getAccountByKey(ctxKey) {
    return this.db.prepare("SELECT * FROM accounts WHERE ctx_key=?").get(ctxKey) ?? null;
  }

  /**
   * Is this mailbox local-part already used by any account?
   *
   * Matches on the local-part rather than the full address: the same prefix on
   * a different domain is still a reused identity, and providers may pick the
   * domain themselves. Cheap enough to call in a generate-and-retry loop —
   * `email` is UNIQUE, so SQLite already has an index on it.
   */
  localPartTaken(localPart) {
    const row = this.db
      .prepare("SELECT 1 FROM accounts WHERE email = ? OR email LIKE ? LIMIT 1")
      .get(localPart, `${localPart}@%`);
    return row !== undefined;
  }

  /** Full-row update of the mutable registration fields. */
  updateAccount(a) {
    this.db
      .prepare(
        `UPDATE accounts SET
           email=?, password=?, name=?, user_id=?, session_token=?, session_cookies=?,
           org_id=?, workspace_id=?, agent_id=?, ctx_key=?, task_key=?, credits=?,
           models=?, status=?, error=?, device=?, updated_at=datetime('now')
         WHERE id=?`,
      )
      .run(
        a.email, a.password, a.name ?? "", a.user_id ?? "", a.session_token ?? "",
        a.session_cookies ?? "", a.org_id ?? "", a.workspace_id ?? "", a.agent_id ?? "",
        a.ctx_key ?? "", a.task_key ?? "", a.credits ?? 0, a.models ?? "",
        a.status, a.error ?? "", a.device ?? "", a.id,
      );
    this._changed();
  }

  setStatus(id, status, error = "") {
    this.db
      .prepare("UPDATE accounts SET status=?, error=?, updated_at=datetime('now') WHERE id=?")
      .run(status, error, id);
    this._changed();
  }

  setStatusByKey(ctxKey, status, error = "") {
    const info = this.db
      .prepare("UPDATE accounts SET status=?, error=?, updated_at=datetime('now') WHERE ctx_key=?")
      .run(status, error, ctxKey);
    this._changed();
    return info.changes > 0;
  }

  setCredits(id, credits) {
    this.db
      .prepare("UPDATE accounts SET credits=?, updated_at=datetime('now') WHERE id=?")
      .run(credits, id);
    this._changed();
  }

  /**
   * Record that a key was just dispatched (enables LRU + idle diagnostics).
   *
   * Deliberately does NOT call `_changed()`. `last_used_at` feeds diagnostics,
   * not the key list or balances, and this fires on EVERY forwarded request —
   * invalidating here would blow the snapshot cache constantly and reinstate
   * the 440 ms event-loop stall the cache exists to prevent.
   */
  touchKey(ctxKey) {
    this.db
      .prepare("UPDATE accounts SET last_used_at=datetime('now') WHERE ctx_key=?")
      .run(ctxKey);
  }

  listAccounts(status = null) {
    return status
      ? this.db.prepare("SELECT * FROM accounts WHERE status=? ORDER BY id").all(status)
      : this.db.prepare("SELECT * FROM accounts ORDER BY id").all();
  }

  /** Accounts worth re-probing: active or exhausted, and actually bootstrapped. */
  listForRefresh() {
    return this.db
      .prepare(
        `SELECT * FROM accounts
         WHERE status IN (?,?) AND org_id != '' ORDER BY id`,
      )
      .all(Status.ACTIVE, Status.EXHAUSTED);
  }

  /** Usable keys for the relay: active, has a key, and above the floor. */
  activeKeys(minCredits = 0) {
    return this.db
      .prepare(
        `SELECT ctx_key FROM accounts
         WHERE status=? AND ctx_key != '' AND credits >= ? ORDER BY id`,
      )
      .all(Status.ACTIVE, minCredits)
      .map((r) => r.ctx_key);
  }

  activeKeyCredits(minCredits = 0) {
    return this.db
      .prepare(
        `SELECT ctx_key AS key, credits FROM accounts
         WHERE status=? AND ctx_key != '' AND credits >= ? ORDER BY id`,
      )
      .all(Status.ACTIVE, minCredits);
  }

  deleteAccount(id) {
    const n = this.db.prepare("DELETE FROM accounts WHERE id=?").run(id).changes;
    this._changed();
    return n > 0;
  }

  deleteByStatus(status) {
    const n = this.db.prepare("DELETE FROM accounts WHERE status=?").run(status).changes;
    this._changed();
    return n;
  }

  /**
   * Count rows created since `iso` (UTC "YYYY-MM-DD HH:MM:SS").
   *
   * Counts EVERY status on purpose: a failed registration still burned a
   * mailbox, an exit IP, and upstream anti-abuse budget, so the autofill daily
   * cap must charge for it. Excluding failures would let a broken run retry all
   * day under a cap that never fills.
   */
  countCreatedSince(iso) {
    return this.db
      .prepare("SELECT COUNT(*) AS n FROM accounts WHERE created_at >= ?")
      .get(iso).n;
  }

  stats() {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM accounts GROUP BY status")
      .all();
    const out = { total: 0, active: 0, pending: 0, failed: 0, disabled: 0, exhausted: 0, credits: 0 };
    for (const r of rows) {
      out.total += r.n;
      if (r.status in out) out[r.status] = r.n;
    }
    out.credits =
      this.db
        .prepare("SELECT COALESCE(SUM(credits),0) AS c FROM accounts WHERE status=?")
        .get(Status.ACTIVE).c ?? 0;
    return out;
  }

  /** Flip exhausted-but-funded accounts back to active (no upstream probe). */
  restoreFundedExhausted(minCredits) {
    const n = this.db
      .prepare(
        `UPDATE accounts SET status=?, error='', updated_at=datetime('now')
         WHERE status=? AND credits >= ?`,
      )
      .run(Status.ACTIVE, Status.EXHAUSTED, minCredits).changes;
    this._changed();
    return n;
  }

  // ---------- proxies ----------

  addProxy(url) {
    this.db.prepare("INSERT OR IGNORE INTO proxies (url) VALUES (?)").run(url);
    return this.db.prepare("SELECT * FROM proxies WHERE url=?").get(url);
  }

  /**
   * Proxies eligible for the rotation right now.
   *
   * "Usable" = enabled, not known-dead, and not cooling down. A never-checked
   * proxy counts as usable so a freshly added one gets a chance.
   */
  listProxies({ onlyUsable = false } = {}) {
    if (!onlyUsable) return this.db.prepare("SELECT * FROM proxies ORDER BY id").all();
    return this.db
      .prepare(
        `SELECT * FROM proxies
         WHERE enabled=1 AND state != ?
           AND (cooldown_until IS NULL OR cooldown_until <= datetime('now'))
         ORDER BY id`,
      )
      .all(ProxyState.DEAD);
  }

  /**
   * The enabled, non-dead proxy whose cooldown expires soonest.
   *
   * Used when every proxy is cooling: falling back to a direct connection there
   * would send every registration out of the host's own IP — precisely what the
   * proxy pool exists to prevent, and a fast route to getting that IP flagged.
   * Reusing the closest-to-ready proxy keeps egress rotating even in the worst
   * case.
   */
  nextRecoveringProxy() {
    return this.db
      .prepare(
        `SELECT * FROM proxies
         WHERE enabled=1 AND state != ?
         ORDER BY COALESCE(cooldown_until, '0000') ASC, id ASC
         LIMIT 1`,
      )
      .get(ProxyState.DEAD) ?? null;
  }

  recordProxyCheck(id, { state, exitIp = "", latencyMs = null, error = "" }) {
    // A successful health check clears any cooldown: the probe is direct
    // evidence the exit works again, which outranks a penalty earned earlier.
    const clearCooldown = state === ProxyState.ALIVE ? ", cooldown_until=NULL, consecutive_failures=0" : "";
    this.db
      .prepare(
        `UPDATE proxies SET state=?, exit_ip=?, latency_ms=?, last_error=?,
           last_check_at=datetime('now')${clearCooldown} WHERE id=?`,
      )
      .run(state, exitIp, latencyMs, error, id);
  }

  /**
   * Record a request outcome and apply the cooldown.
   *
   * `consecutive_failures` drives exponential backoff in the caller. A flat
   * cooldown means a permanently broken proxy rejoins the rotation on a fixed
   * cycle forever, burning one real request every time.
   *
   * @returns {number} the new consecutive-failure count (0 on success)
   */
  recordProxyResult(id, ok, cooldownSec = 0) {
    if (ok) {
      this.db
        .prepare(
          `UPDATE proxies SET success_count=success_count+1,
             consecutive_failures=0, cooldown_until=NULL WHERE id=?`,
        )
        .run(id);
      return 0;
    }
    this.db
      .prepare(
        `UPDATE proxies SET failure_count=failure_count+1,
           consecutive_failures=consecutive_failures+1,
           cooldown_until=datetime('now', '+' || ? || ' seconds') WHERE id=?`,
      )
      .run(Math.max(0, Math.round(cooldownSec)), id);
    return this.db
      .prepare("SELECT consecutive_failures AS n FROM proxies WHERE id=?")
      .get(id)?.n ?? 0;
  }

  /** Clear the cooldown and failure streak (manual "retry now"). */
  clearProxyCooldown(id = null) {
    const sql = `UPDATE proxies SET cooldown_until=NULL, consecutive_failures=0`;
    return id === null
      ? this.db.prepare(sql).run().changes
      : this.db.prepare(`${sql} WHERE id=?`).run(id).changes;
  }

  setProxyEnabled(id, enabled) {
    this.db.prepare("UPDATE proxies SET enabled=? WHERE id=?").run(enabled ? 1 : 0, id);
  }

  deleteProxy(id) {
    return this.db.prepare("DELETE FROM proxies WHERE id=?").run(id).changes > 0;
  }

  deleteDeadProxies() {
    return this.db.prepare("DELETE FROM proxies WHERE state=?").run(ProxyState.DEAD).changes;
  }

  // ---------- usage ----------

  /**
   * Upsert per-key usage counters pushed by the relay.
   *
   * `cost_usd` accumulates a restart-safe lifetime total: the relay reports its
   * own since-boot figure in `cost_usd_seen`, so a value that went DOWN means
   * the relay restarted and the whole new reading is the delta.
   */
  upsertKeyUsage(rows) {
    const stmt = this.db.prepare(
      `INSERT INTO key_usage (masked_key, account_id, requests, prompt_tokens,
         completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens,
         credits_spent, credits_left, cost_usd, cost_usd_seen, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(masked_key) DO UPDATE SET
         account_id=COALESCE(excluded.account_id, key_usage.account_id),
         requests=excluded.requests,
         prompt_tokens=excluded.prompt_tokens,
         completion_tokens=excluded.completion_tokens,
         total_tokens=excluded.total_tokens,
         cache_read_tokens=excluded.cache_read_tokens,
         cache_write_tokens=excluded.cache_write_tokens,
         credits_spent=excluded.credits_spent,
         credits_left=excluded.credits_left,
         cost_usd = key_usage.cost_usd + (CASE
           WHEN excluded.cost_usd_seen >= key_usage.cost_usd_seen
           THEN excluded.cost_usd_seen - key_usage.cost_usd_seen
           ELSE excluded.cost_usd_seen END),
         cost_usd_seen=excluded.cost_usd_seen,
         updated_at=datetime('now')`,
    );
    const tx = this.db.prepare("BEGIN");
    tx.run();
    try {
      for (const r of rows) {
        stmt.run(
          r.maskedKey, r.accountId ?? null, r.requests ?? 0, r.promptTokens ?? 0,
          r.completionTokens ?? 0, r.totalTokens ?? 0, r.cacheReadTokens ?? 0,
          r.cacheWriteTokens ?? 0, r.creditsSpent ?? 0, r.creditsLeft ?? 0,
          // On first insert the lifetime total IS the first reading — seeding it
          // to 0 here would silently discard everything the relay accumulated
          // before its first push. The UPDATE branch then adds only deltas.
          r.costUsd ?? 0, r.costUsd ?? 0,
        );
      }
      this.db.prepare("COMMIT").run();
    } catch (e) {
      this.db.prepare("ROLLBACK").run();
      throw e;
    }
  }

  listKeyUsage() {
    return this.db.prepare("SELECT * FROM key_usage ORDER BY total_tokens DESC").all();
  }

  sumCostUsd() {
    return this.db.prepare("SELECT COALESCE(SUM(cost_usd),0) AS c FROM key_usage").get().c;
  }

  insertUsageSample(s) {
    this.db
      .prepare(
        `INSERT INTO usage_samples (requests, prompt_tokens, completion_tokens,
           total_tokens, cache_read_tokens, cache_write_tokens, credits_spent, cost_usd)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.requests ?? 0, s.promptTokens ?? 0, s.completionTokens ?? 0,
        s.totalTokens ?? 0, s.cacheReadTokens ?? 0, s.cacheWriteTokens ?? 0,
        s.creditsSpent ?? 0, s.costUsd ?? 0,
      );
    // Keep the series bounded; the dashboard never looks past a few days.
    this.db.prepare("DELETE FROM usage_samples WHERE ts < datetime('now','-7 days')").run();
  }

  listUsageSamples(hours = 24) {
    return this.db
      .prepare(
        `SELECT * FROM usage_samples
         WHERE ts >= datetime('now', '-' || ? || ' hours') ORDER BY ts`,
      )
      .all(hours);
  }
}

/**
 * One-shot migration: Go pool SQLite → v2 schema.
 *
 * Copies accounts, settings, key usage and the usage time-series out of the old
 * `account-pool/backend/data/pool.db` into the new store.
 *
 * Design decisions:
 *
 *   - READ-ONLY on the source. The old DB is never modified, so the Go pool
 *     stays runnable and this can be re-run after a dry run.
 *   - IDEMPOTENT. Accounts are keyed by their UNIQUE email; re-running updates
 *     rather than duplicating. Safe to re-run after a partial failure.
 *   - `id` is NOT preserved. Old ids leak into nothing the relay depends on
 *     (keys are matched by ctx_key / masked key), and letting SQLite assign
 *     fresh ones avoids fighting AUTOINCREMENT. key_usage rows are re-linked to
 *     the NEW account ids via ctx_key, which also backfills the account_id
 *     column that the old schema never had.
 *   - WARP/egress settings are intentionally dropped: the new proxy pool has a
 *     different model and the old values (`egress_mode=direct`, empty pool)
 *     carry no information.
 *
 * Usage:
 *   node src/pool/migrate.mjs <old.db> <new.db> [--dry-run]
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Store, maskKey } from "./store.mjs";

/** Settings worth carrying over. Egress/WARP keys are deliberately excluded. */
const KEEP_SETTINGS = new Set([
  "concurrency",
  "autofill_enabled",
  "autofill_min_credits",
  "autofill_target_credits",
  "autofill_daily_cap",
  "autofill_max_per_run",
  "autofill_window",
]);

/**
 * @param {string} oldPath source SQLite path (read-only)
 * @param {Store}  store   destination store
 * @param {{dryRun?: boolean, log?: (s:string)=>void}} opts
 */
export function migrate(oldPath, store, { dryRun = false, log = console.log } = {}) {
  if (!existsSync(oldPath)) throw new Error(`source DB not found: ${oldPath}`);
  const src = new DatabaseSync(oldPath, { readOnly: true });

  const result = {
    accounts: { inserted: 0, updated: 0, skipped: 0 },
    settings: 0,
    keyUsage: { migrated: 0, linked: 0 },
    samples: 0,
  };

  try {
    const tables = new Set(
      src.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    );

    // ---- accounts ----
    if (tables.has("accounts")) {
      const rows = src.prepare("SELECT * FROM accounts ORDER BY id").all();
      for (const r of rows) {
        if (!r.email) {
          result.accounts.skipped++;
          continue;
        }
        if (dryRun) {
          result.accounts.inserted++;
          continue;
        }
        const existing = store.db
          .prepare("SELECT id FROM accounts WHERE email=?")
          .get(r.email);

        if (existing) {
          store.updateAccount({ ...r, id: existing.id });
          result.accounts.updated++;
        } else {
          // Insert with the original timestamps: created_at drives the autofill
          // daily cap, so rewriting it to "now" would make every migrated
          // account look freshly registered and instantly exhaust the budget.
          const info = store.db
            .prepare(
              `INSERT INTO accounts
                 (email,password,name,user_id,session_token,session_cookies,org_id,
                  workspace_id,agent_id,ctx_key,task_key,credits,models,status,error,
                  created_at,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              r.email, r.password ?? "", r.name ?? "", r.user_id ?? "",
              r.session_token ?? "", r.session_cookies ?? "", r.org_id ?? "",
              r.workspace_id ?? "", r.agent_id ?? "", r.ctx_key ?? "",
              r.task_key ?? "", r.credits ?? 0, r.models ?? "",
              r.status ?? "pending", r.error ?? "",
              r.created_at ?? new Date().toISOString().slice(0, 19).replace("T", " "),
              r.updated_at ?? new Date().toISOString().slice(0, 19).replace("T", " "),
            );
          if (!info.lastInsertRowid) result.accounts.skipped++;
          else result.accounts.inserted++;
        }
      }
    }

    // ---- settings ----
    if (tables.has("settings")) {
      for (const r of src.prepare("SELECT key,value FROM settings").all()) {
        if (!KEEP_SETTINGS.has(r.key)) continue;
        if (!dryRun) store.setSetting(r.key, r.value);
        result.settings++;
      }
    }

    // ---- key_usage ----
    // Re-link to the new account ids via ctx_key. The old schema joined usage to
    // accounts by re-deriving the masked key in two languages; here we resolve
    // it once and store account_id so the join stops being string-fragile.
    if (tables.has("key_usage")) {
      const maskToId = new Map();
      if (!dryRun) {
        for (const a of store.db
          .prepare("SELECT id, ctx_key FROM accounts WHERE ctx_key != ''")
          .all()) {
          maskToId.set(maskKey(a.ctx_key), a.id);
        }
      }
      for (const u of src.prepare("SELECT * FROM key_usage").all()) {
        const accountId = maskToId.get(u.masked_key) ?? null;
        if (accountId) result.keyUsage.linked++;
        if (!dryRun) {
          store.db
            .prepare(
              `INSERT INTO key_usage (masked_key,account_id,requests,prompt_tokens,
                 completion_tokens,total_tokens,cache_read_tokens,cache_write_tokens,
                 credits_spent,credits_left,cost_usd,cost_usd_seen,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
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
                 cost_usd=excluded.cost_usd,
                 cost_usd_seen=excluded.cost_usd_seen`,
            )
            .run(
              u.masked_key, accountId, u.requests ?? 0, u.prompt_tokens ?? 0,
              u.completion_tokens ?? 0, u.total_tokens ?? 0, u.cache_read_tokens ?? 0,
              u.cache_write_tokens ?? 0, u.credits_spent ?? 0, u.credits_left ?? 0,
              u.cost_usd ?? 0, u.cost_usd_seen ?? 0,
              u.updated_at ?? new Date().toISOString().slice(0, 19).replace("T", " "),
            );
        }
        result.keyUsage.migrated++;
      }
    }

    // ---- usage_samples ----
    if (tables.has("usage_samples")) {
      const rows = src.prepare("SELECT * FROM usage_samples ORDER BY ts").all();
      if (!dryRun && rows.length) {
        const stmt = store.db.prepare(
          `INSERT INTO usage_samples (ts,requests,prompt_tokens,completion_tokens,
             total_tokens,cache_read_tokens,cache_write_tokens,credits_spent,cost_usd)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        );
        store.db.prepare("BEGIN").run();
        try {
          for (const s of rows) {
            stmt.run(
              s.ts, s.requests ?? 0, s.prompt_tokens ?? 0, s.completion_tokens ?? 0,
              s.total_tokens ?? 0, s.cache_read_tokens ?? 0, s.cache_write_tokens ?? 0,
              s.credits_spent ?? 0, s.cost_usd ?? 0,
            );
          }
          store.db.prepare("COMMIT").run();
        } catch (e) {
          store.db.prepare("ROLLBACK").run();
          throw e;
        }
      }
      result.samples = rows.length;
    }
  } finally {
    src.close();
  }

  return result;
}

// ---- CLI ----
// pathToFileURL handles the Windows drive-letter form (file:///C:/…) that naive
// "file://" + path concatenation gets wrong, silently turning this into a no-op.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , oldPath, newPath, ...flags] = process.argv;
  if (!oldPath || !newPath) {
    console.error("usage: node src/pool/migrate.mjs <old.db> <new.db> [--dry-run]");
    process.exit(1);
  }
  const dryRun = flags.includes("--dry-run");
  const store = new Store(newPath);
  try {
    const r = migrate(oldPath, store, { dryRun });
    console.log(dryRun ? "=== DRY RUN (nothing written) ===" : "=== MIGRATED ===");
    console.log(`accounts : +${r.accounts.inserted} new, ${r.accounts.updated} updated, ${r.accounts.skipped} skipped`);
    console.log(`settings : ${r.settings}`);
    console.log(`key_usage: ${r.keyUsage.migrated} rows (${r.keyUsage.linked} linked to an account)`);
    console.log(`samples  : ${r.samples}`);
    if (!dryRun) {
      const st = store.stats();
      console.log(`\nresult   : ${st.total} accounts, ${st.active} active, ${st.credits} credits`);
    }
  } finally {
    store.close();
  }
}

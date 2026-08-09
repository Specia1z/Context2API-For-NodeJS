#!/usr/bin/env node
/**
 * MCP server exposing the account pool to a model.
 *
 * Purpose: let the model keep the pool topped up on its own — read the credit
 * level, and register replacements when it runs low.
 *
 * There is no "conversation ended" hook in MCP; the model decides when to call.
 * So the tools are built to be safe to call repeatedly and out of order:
 *
 *   · pool_status  — read-only, cheap, always safe.
 *   · pool_topup   — checks the threshold ITSELF and refuses when the pool is
 *                    already healthy. The model cannot accidentally spend a
 *                    registration by calling it too often, and does not have to
 *                    remember the threshold.
 *   · pool_refresh — re-reads balances from upstream. Separate because it costs
 *                    real requests, and a stale-by-minutes number is fine for a
 *                    threshold check.
 *
 * Transport is stdio with newline-delimited JSON-RPC 2.0 — no SDK dependency,
 * so this runs from the repo with nothing installed.
 */
import { createInterface } from "node:readline";

const BASE = (process.env.POOL_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");
const TOKEN = process.env.POOL_TOKEN || process.env.RELAY_API_KEY || "";
/** Register when total credits fall below this. One account ≈ 600 credits. */
const MIN_CREDITS = Number(process.env.POOL_MIN_CREDITS || 1200);
/** Accounts to register per top-up. Kept small: each costs a mailbox + captcha. */
const BATCH = Math.max(1, Number(process.env.POOL_TOPUP_BATCH || 2));

async function callApi(path, { method = "GET", body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const detail = json?.error ?? json?.message ?? text.slice(0, 200);
    throw new Error(`${method} ${path} → HTTP ${res.status}: ${detail}`);
  }
  return json;
}

const TOOLS = [
  {
    name: "pool_status",
    description:
      "查询 Context2API 账号池当前水位：总积分、可用账号数、各状态数量，以及是否低于补号阈值。只读，无副作用，可随时调用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "pool_topup",
    description:
      "在账号池积分不足时注册新账号补充。会先自行检查阈值——若水位充足则不注册并说明原因，因此可以安全地重复调用。注册为后台任务，本工具立即返回，不等待完成。",
    inputSchema: {
      type: "object",
      properties: {
        count: {
          type: "integer", minimum: 1, maximum: 10,
          description: `注册数量，默认 ${BATCH}。每个账号约 600 积分。`,
        },
        min_credits: {
          type: "integer", minimum: 0,
          description: `低于该积分才注册，默认 ${MIN_CREDITS}。`,
        },
        force: {
          type: "boolean",
          description: "true 则跳过阈值检查，无论水位如何都注册。默认 false。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pool_refresh",
    description:
      "从上游重新拉取所有账号的真实积分余额并更新本地记录。会产生真实的上游请求，仅在需要准确数字时调用；阈值判断用 pool_status 的缓存值即可。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

async function runTool(name, args = {}) {
  if (name === "pool_status") {
    const s = await callApi("/api/stats");
    const low = s.credits < MIN_CREDITS;
    return {
      credits: s.credits,
      accounts: { active: s.active, exhausted: s.exhausted, failed: s.failed, total: s.total },
      threshold: MIN_CREDITS,
      below_threshold: low,
      advice: low
        ? `积分 ${s.credits} 低于阈值 ${MIN_CREDITS}，建议调用 pool_topup 补号。`
        : `积分 ${s.credits} 充足（阈值 ${MIN_CREDITS}），无需补号。`,
    };
  }

  if (name === "pool_topup") {
    const min = args.min_credits ?? MIN_CREDITS;
    const count = args.count ?? BATCH;

    // The threshold lives here, not in the prompt: the model would otherwise
    // have to remember it and could burn registrations by re-calling.
    if (!args.force) {
      const s = await callApi("/api/stats");
      if (s.credits >= min) {
        return {
          registered: false,
          reason: "above_threshold",
          credits: s.credits,
          threshold: min,
          message: `积分 ${s.credits} 已达阈值 ${min}，未注册。`,
        };
      }
    }

    const job = await callApi("/api/register", { method: "POST", body: { count } });
    // A job already running is the normal case when called twice in quick
    // succession, not an error worth surfacing as a failure.
    if (job?.running === false && job?.error) {
      return { registered: false, reason: "job_rejected", message: job.error };
    }
    return {
      registered: true,
      count,
      job_id: job?.id ?? null,
      message: `已启动注册任务，目标 ${count} 个账号。注册为后台进行，约每个 40-60 秒；稍后用 pool_status 查看结果。`,
    };
  }

  if (name === "pool_refresh") {
    const r = await callApi("/api/credits/refresh", { method: "POST" });
    return {
      ...r,
      message: `已刷新 ${r?.total ?? 0} 个账号：可用 ${r?.active ?? 0}，耗尽 ${r?.exhausted ?? 0}。`,
    };
  }

  throw new Error(`未知工具: ${name}`);
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(req) {
  const { id, method, params } = req;
  // Notifications carry no id and must not be answered.
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      return {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "context2api-pool", version: "1.0.0" },
      };
    }
    if (method === "tools/list") return { tools: TOOLS };
    if (method === "tools/call") {
      const result = await runTool(params?.name, params?.arguments ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    if (isNotification) return undefined; // notifications/initialized etc.
    throw Object.assign(new Error(`未实现的方法: ${method}`), { code: -32601 });
  } catch (err) {
    if (isNotification) return undefined;
    // Tool failures are reported as tool results, not protocol errors, so the
    // model can read the message and react instead of seeing a broken server.
    if (method === "tools/call") {
      return {
        content: [{ type: "text", text: `调用失败: ${err.message}` }],
        isError: true,
      };
    }
    throw err;
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  try {
    const result = await handle(req);
    if (result !== undefined) write({ jsonrpc: "2.0", id: req.id, result });
  } catch (err) {
    if (req.id !== undefined && req.id !== null) {
      write({
        jsonrpc: "2.0", id: req.id,
        error: { code: err.code ?? -32603, message: err.message },
      });
    }
  }
});

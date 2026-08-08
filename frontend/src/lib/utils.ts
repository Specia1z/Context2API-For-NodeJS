import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Compact number formatting: 1234 → 1.2K, 1234567 → 1.2M. */
export function fmtNum(n: number | undefined | null): string {
  if (n == null || !Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (Math.abs(n) >= 1e4) return (n / 1e3).toFixed(1) + "K";
  return Math.round(n).toLocaleString();
}

export function fmtUsd(n: number | undefined | null): string {
  if (n == null || !Number.isFinite(n)) return "$0";
  return n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}小时${m % 60}分`;
  return `${Math.floor(h / 24)}天${h % 24}小时`;
}

/**
 * Parse a timestamp coming from either the pool DB or a JS epoch.
 *
 * SQLite writes `datetime('now')`, which is UTC but formatted as
 * "2026-08-08 20:30:20" — no `T`, no `Z`. `new Date()` treats that shape as
 * LOCAL time, so on a GMT+8 host every account timestamp was read 8 hours in
 * the future: "最近使用" showed times that had not happened yet, and relTime
 * rendered them as "8小时后".
 *
 * Appending `Z` (after normalising the space to `T`) tells the parser what the
 * backend actually meant. Numbers and already-ISO strings pass through, since
 * those carry their own zone.
 */
function parseTs(ts: number | string): number {
  if (typeof ts === "number") return ts;
  // "YYYY-MM-DD HH:MM:SS" — the SQLite shape, UTC but unmarked.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts)) {
    return new Date(ts.replace(" ", "T") + "Z").getTime();
  }
  return new Date(ts).getTime();
}

export function fmtTime(ts: number | string | null | undefined): string {
  if (!ts) return "-";
  const t = parseTs(ts);
  if (Number.isNaN(t)) return "-";
  return new Date(t).toLocaleString("zh-CN", { hour12: false });
}

export function relTime(ts: number | string | null | undefined): string {
  if (!ts) return "从未";
  const d = parseTs(ts);
  if (Number.isNaN(d)) return "从未";
  const diff = Date.now() - d;
  if (diff < 0) return fmtDuration(-diff) + "后";
  if (diff < 5000) return "刚刚";
  return fmtDuration(diff) + "前";
}

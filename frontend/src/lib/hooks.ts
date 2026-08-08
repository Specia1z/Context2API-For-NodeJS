import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Poll an async source on an interval.
 *
 * Three things this handles that a naive useEffect+setInterval does not:
 *  - it does not overlap: a slow response never stacks up behind the timer
 *  - it pauses when the tab is hidden, so a background tab stops burning
 *    requests (and the first refresh on return is immediate, not one tick late)
 *  - it keeps the last good value on error, so a transient failure blanks
 *    nothing on screen
 */
export function usePoll<T>(
  fn: () => Promise<T>,
  intervalMs: number,
  deps: unknown[] = [],
): { data: T | null; error: string | null; loading: boolean; refresh: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const inFlight = useRef(false);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const run = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    run();
    if (intervalMs <= 0) return;
    let timer = window.setInterval(run, intervalMs);
    const onVisible = () => {
      window.clearInterval(timer);
      if (document.visibilityState === "visible") {
        run();
        timer = window.setInterval(run, intervalMs);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, run, ...deps]);

  return { data, error, loading, refresh: run };
}

/** Transient toast notifications. */
export type Toast = { id: number; kind: "ok" | "err" | "info"; text: string };

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast["kind"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);
  return {
    toasts,
    ok: (t: string) => push("ok", t),
    err: (t: string) => push("err", t),
    info: (t: string) => push("info", t),
  };
}

/** Run an async action with a loading flag and unified error reporting. */
export function useAction(onError?: (msg: string) => void) {
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      try {
        return await fn();
      } catch (e: any) {
        onError?.(e?.message ?? String(e));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [onError],
  );
  return { busy, run };
}

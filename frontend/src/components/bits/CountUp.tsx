/**
 * Animated number — vendored from reactbits.dev (CountUp-TS-TW).
 *
 * ADAPTED for a polling dashboard. Two changes from upstream:
 *
 *   1. No reset-to-`from` on update. Upstream rewrites the DOM text back to
 *      `from` in an effect keyed on `to`, which is fine for a one-shot landing
 *      page but wrong here: this dashboard re-polls every 5s, so every metric
 *      would blink back to 0 and re-count on each refresh. We now animate from
 *      the value currently on screen to the new one, so a poll that changes
 *      1,240 → 1,255 tweens those two numbers instead of restarting.
 *
 *   2. `once: true` in-view gating dropped for the same reason — after the
 *      first render the element stays in view and further updates must still
 *      animate.
 *
 * Honors prefers-reduced-motion by snapping straight to the value.
 */
import { useMotionValue, useSpring } from "motion/react";
import { useCallback, useEffect, useRef } from "react";

interface CountUpProps {
  to: number;
  from?: number;
  duration?: number;
  className?: string;
  separator?: string;
  /** Decimal places; inferred from the value when omitted. */
  decimals?: number;
  /** Rendered before/after the number so they animate as one unit. */
  prefix?: string;
  suffix?: string;
}

export default function CountUp({
  to,
  from = 0,
  duration = 1.1,
  className = "",
  separator = ",",
  decimals,
  prefix = "",
  suffix = "",
}: CountUpProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const started = useRef(false);
  const motionValue = useMotionValue(from);

  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  const springValue = useSpring(motionValue, {
    damping: 20 + 40 * (1 / duration),
    stiffness: 100 * (1 / duration),
  });

  const places =
    decimals ?? (String(to).includes(".") ? String(to).split(".")[1].length : 0);

  const format = useCallback(
    (n: number) => {
      const s = Intl.NumberFormat("en-US", {
        useGrouping: !!separator,
        minimumFractionDigits: places,
        maximumFractionDigits: places,
      }).format(n);
      return prefix + (separator === "," ? s : s.replace(/,/g, separator)) + suffix;
    },
    [places, separator, prefix, suffix],
  );

  // Drive the DOM directly rather than through React state: this updates every
  // animation frame, and re-rendering the tree 60x/sec per metric would be a
  // needless amount of work for text that only ever changes in place.
  useEffect(() => {
    const unsubscribe = springValue.on("change", (v: number) => {
      if (ref.current) ref.current.textContent = format(v);
    });
    return () => unsubscribe();
  }, [springValue, format]);

  useEffect(() => {
    if (reduced) {
      if (ref.current) ref.current.textContent = format(to);
      motionValue.jump(to);
      return;
    }
    // First paint starts from `from`; later updates tween from wherever the
    // spring currently sits, which is what makes a poll look like a nudge
    // rather than a restart.
    if (!started.current) {
      started.current = true;
      if (ref.current) ref.current.textContent = format(from);
    }
    motionValue.set(to);
  }, [to, from, motionValue, format, reduced]);

  return <span className={className} ref={ref} />;
}

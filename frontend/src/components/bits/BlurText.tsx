/**
 * Per-word blur-in reveal.
 *
 * Reimplemented on CSS animations rather than the React Bits original, which
 * renders each word as a `motion.span`. That single import pulls in motion's
 * DOM layer — the projection engine, VisualElement, feature bundles — because
 * `motion.*` components support layout animation, gestures and variants. None
 * of that is used here, and the measured cost was ~115 KB on a bundle that
 * ships inlined in one HTML file.
 *
 * `useMotionValue`/`useSpring` (what CountUp uses) do NOT pull that runtime in,
 * which is why this file avoids `motion.*` specifically rather than motion
 * altogether.
 *
 * Behaviour kept from the original: reveals on scroll into view, staggers per
 * segment, and respects prefers-reduced-motion (handled in the CSS).
 */
import { useEffect, useRef, useState } from "react";

interface BlurTextProps {
  text?: string;
  /** Stagger between segments, in ms. */
  delay?: number;
  className?: string;
  animateBy?: "words" | "letters";
  direction?: "top" | "bottom";
  threshold?: number;
  rootMargin?: string;
  onAnimationComplete?: () => void;
}

export default function BlurText({
  text = "",
  delay = 60,
  className = "",
  animateBy = "words",
  direction = "top",
  threshold = 0.1,
  rootMargin = "0px",
  onAnimationComplete,
}: BlurTextProps) {
  const segments = animateBy === "words" ? text.split(" ") : text.split("");
  const [inView, setInView] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setInView(true);
          io.unobserve(el);
        }
      },
      { threshold, rootMargin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [threshold, rootMargin]);

  useEffect(() => {
    if (!inView || !onAnimationComplete) return;
    const t = setTimeout(onAnimationComplete, segments.length * delay + 600);
    return () => clearTimeout(t);
  }, [inView, segments.length, delay, onAnimationComplete]);

  return (
    <p ref={ref} className={`flex flex-wrap ${className}`}>
      {segments.map((seg, i) => (
        <span
          key={i}
          className={inView ? (direction === "top" ? "blur-in-top" : "blur-in-bottom") : undefined}
          style={{
            display: "inline-block",
            whiteSpace: "pre",
            animationDelay: `${i * delay}ms`,
            // Pre-animation state. Without it the text paints fully visible for
            // one frame before the animation class applies.
            ...(inView
              ? {}
              : {
                  filter: "blur(10px)",
                  opacity: 0,
                  transform: `translateY(${direction === "top" ? -20 : 20}px)`,
                }),
          }}
        >
          {animateBy === "words" && i < segments.length - 1 ? `${seg} ` : seg}
        </span>
      ))}
    </p>
  );
}

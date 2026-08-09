/**
 * Ambient background for the login landing page.
 *
 * Hand-rolled rather than taken from React Bits: every ambient background there
 * (Aurora, Particles, Threads, LightRays, Balatro…) needs `ogl`, and the richer
 * ones need `three` + @react-three/fiber. That is 150-600 KB of WebGL for a
 * screen the user sees for a few seconds — and this app ships as one inlined
 * HTML file, so every byte is startup cost. Two blurred CSS gradient blobs and
 * a grid get most of the depth for zero new dependencies.
 *
 * Honors prefers-reduced-motion by rendering the same composition static: the
 * layout must not depend on the animation running.
 */
import { useEffect, useState } from "react";

export function AuroraBackground() {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const on = () => setReduced(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {/* Grid: gives the plane a sense of scale, masked so it fades outward
          instead of ending on a hard edge. */}
      <div
        className="absolute inset-0 opacity-[0.35] dark:opacity-25"
        style={{
          backgroundImage:
            "linear-gradient(to right, var(--border) 1px, transparent 1px)," +
            "linear-gradient(to bottom, var(--border) 1px, transparent 1px)",
          backgroundSize: "56px 56px",
          maskImage: "radial-gradient(ellipse 80% 60% at 50% 40%, #000 40%, transparent 100%)",
          WebkitMaskImage: "radial-gradient(ellipse 80% 60% at 50% 40%, #000 40%, transparent 100%)",
        }}
      />

      {/* Two slow-drifting colour fields. Blur is what turns two circles into
          something that reads as light rather than as shapes. */}
      <div
        className={reduced ? "" : "aurora-drift-a"}
        style={{
          position: "absolute",
          top: "-18%",
          left: "8%",
          width: "46vw",
          height: "46vw",
          maxWidth: 620,
          maxHeight: 620,
          borderRadius: "50%",
          filter: "blur(90px)",
          background:
            "radial-gradient(circle, color-mix(in oklch, var(--primary) 42%, transparent) 0%, transparent 68%)",
        }}
      />
      <div
        className={reduced ? "" : "aurora-drift-b"}
        style={{
          position: "absolute",
          bottom: "-22%",
          right: "4%",
          width: "42vw",
          height: "42vw",
          maxWidth: 560,
          maxHeight: 560,
          borderRadius: "50%",
          filter: "blur(100px)",
          background:
            "radial-gradient(circle, color-mix(in oklch, var(--chart-5) 34%, transparent) 0%, transparent 68%)",
        }}
      />

      {/* Keeps text legible over the blobs regardless of theme. */}
      <div className="absolute inset-0 bg-background/40" />
    </div>
  );
}

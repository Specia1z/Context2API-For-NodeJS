/**
 * Spotlight card — vendored from reactbits.dev (SpotlightCard-TS-TW).
 *
 * Adapted from upstream in two ways:
 *   1. The original hardcodes `border-neutral-800 bg-neutral-900 rounded-3xl
 *      p-8`, which fights this app's theme. Styling is now driven by the same
 *      --card / --border tokens as shadcn's Card, so light and dark both work
 *      and the radius matches every other surface.
 *   2. The spotlight colour defaults to the --primary token instead of white,
 *      so the highlight belongs to the palette rather than washing it out.
 *
 * Kept as a local copy (React Bits is a copy-paste library, not an npm package)
 * so an upstream change can never silently restyle the dashboard.
 */
import React, { useRef, useState } from "react";
import { cn } from "@/lib/utils";

interface SpotlightCardProps extends React.PropsWithChildren {
  className?: string;
  /** Any CSS colour. Defaults to the theme's primary at low alpha. */
  spotlightColor?: string;
  /** Disables the effect — used to respect prefers-reduced-motion. */
  disabled?: boolean;
}

export default function SpotlightCard({
  children,
  className = "",
  spotlightColor = "color-mix(in oklch, var(--primary) 22%, transparent)",
  disabled = false,
}: SpotlightCardProps) {
  const divRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [opacity, setOpacity] = useState(0);

  const handleMouseMove: React.MouseEventHandler<HTMLDivElement> = (e) => {
    if (!divRef.current || disabled) return;
    const rect = divRef.current.getBoundingClientRect();
    setPosition({ x: e.clientX - rect.left, y: e.clientY - rect.top });
  };

  return (
    <div
      ref={divRef}
      onMouseMove={handleMouseMove}
      onMouseEnter={() => !disabled && setOpacity(1)}
      onMouseLeave={() => setOpacity(0)}
      className={cn(
        "relative overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm",
        "transition-colors duration-200 hover:border-primary/30",
        className,
      )}
    >
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 transition-opacity duration-500 ease-out"
        style={{
          opacity,
          background: `radial-gradient(320px circle at ${position.x}px ${position.y}px, ${spotlightColor}, transparent 70%)`,
        }}
      />
      {children}
    </div>
  );
}

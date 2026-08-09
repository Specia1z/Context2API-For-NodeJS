/**
 * Sweeping-highlight text.
 *
 * CSS-only reimplementation of the React Bits component, for the same reason
 * as BlurText: the original animates a `motion.span`, and importing `motion.*`
 * pulls in motion's whole DOM runtime (projection, VisualElement, gesture and
 * layout features) for what is a moving background-position.
 *
 * The effect is a gradient clipped to the text, slid across on a loop.
 * `color: transparent` + `background-clip: text` is what makes the gradient
 * paint the glyphs instead of the box behind them.
 */
interface ShinyTextProps {
  text: string;
  disabled?: boolean;
  /** Seconds per sweep. */
  speed?: number;
  className?: string;
  /** Base text colour. `currentColor` inherits from the parent (e.g. a button). */
  color?: string;
  shineColor?: string;
  /** Width of the highlight band, as a share of the sweep. */
  spread?: number;
}

export default function ShinyText({
  text,
  disabled = false,
  speed = 3,
  className = "",
  color = "#b5b5b5",
  shineColor = "#ffffff",
  spread = 40,
}: ShinyTextProps) {
  if (disabled) return <span className={className}>{text}</span>;

  const half = Math.max(5, Math.min(50, spread / 2));

  return (
    <span
      className={`shiny-text ${className}`}
      style={
        {
          color: "transparent",
          backgroundImage:
            `linear-gradient(110deg, ${color} ${50 - half}%, ${shineColor} 50%, ${color} ${50 + half}%)`,
          backgroundSize: "250% 100%",
          WebkitBackgroundClip: "text",
          backgroundClip: "text",
          animationDuration: `${speed}s`,
        } as React.CSSProperties
      }
    >
      {text}
    </span>
  );
}

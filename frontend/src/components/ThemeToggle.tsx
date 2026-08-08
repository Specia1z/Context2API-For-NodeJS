/**
 * Light / dark / system switcher.
 *
 * A three-way segmented control rather than a two-state toggle: "follow the
 * system" is a real preference, and collapsing it into a toggle means a user
 * on auto silently loses the sunset switch the moment they touch the control.
 * All three states are visible so the current one is never ambiguous.
 */
import { Monitor, Moon, Sun } from "lucide-react";
import { useTheme, type Theme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const OPTIONS: Array<{ id: Theme; icon: typeof Sun; label: string }> = [
  { id: "light", icon: Sun, label: "浅色" },
  { id: "dark", icon: Moon, label: "深色" },
  { id: "system", icon: Monitor, label: "跟随系统" },
];

export function ThemeToggle() {
  const { theme, setTheme } = useTheme();

  return (
    <div
      role="radiogroup"
      aria-label="主题"
      className="flex items-center gap-0.5 rounded-lg border bg-secondary/40 p-0.5"
    >
      {OPTIONS.map(({ id, icon: Icon, label }) => (
        <button
          key={id}
          role="radio"
          aria-checked={theme === id}
          aria-label={label}
          title={label}
          onClick={() => setTheme(id)}
          className={cn(
            "grid size-6 place-items-center rounded-md transition-colors",
            theme === id
              ? "bg-card text-foreground shadow-[var(--shadow-card)]"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Icon className="size-3.5" />
        </button>
      ))}
    </div>
  );
}

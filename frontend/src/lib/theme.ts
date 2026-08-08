/**
 * Theme switching.
 *
 * Deliberately hand-rolled rather than using `next-themes`: that library is
 * built around Next.js's SSR/hydration model (it injects a blocking script into
 * the document head to avoid a flash before React mounts). This app is a single
 * inlined HTML file with no server rendering, so all of that machinery is dead
 * weight — the same guarantee is met by the inline script in index.html, which
 * runs before first paint.
 *
 * Three states rather than a boolean, because "follow the OS" is a distinct
 * intent from "always light": a user on auto should track their system when it
 * flips at sunset, and only an explicit choice should pin it.
 */
import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark" | "system";

const KEY = "c2a.theme";

/** The concrete appearance a theme resolves to right now. */
export function resolveTheme(theme: Theme): "light" | "dark" {
  if (theme !== "system") return theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function apply(theme: Theme) {
  const resolved = resolveTheme(theme);
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  // Tells the browser to render native widgets (scrollbars, form controls,
  // autofill) in the matching scheme. Without it a light page keeps dark
  // scrollbars, which is the classic giveaway of a bolted-on theme switch.
  root.style.colorScheme = resolved;
}

function read(): Theme {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" || v === "system" ? v : "system";
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(read);

  const setTheme = useCallback((next: Theme) => {
    localStorage.setItem(KEY, next);
    setThemeState(next);
    apply(next);
  }, []);

  useEffect(() => {
    apply(theme);
    if (theme !== "system") return;
    // Only while on "system": follow the OS if it changes mid-session.
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => apply("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);

  return { theme, setTheme, resolved: resolveTheme(theme) };
}

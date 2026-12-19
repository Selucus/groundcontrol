import { useEffect, useSyncExternalStore } from "react";
import { useStore } from "./store";

const mq = window.matchMedia("(prefers-color-scheme: dark)");

function subscribe(cb: () => void): () => void {
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}

export function useResolvedTheme(): "light" | "dark" {
  const pref = useStore((s) => s.theme);
  const systemDark = useSyncExternalStore(subscribe, () => mq.matches);
  return pref === "system" ? (systemDark ? "dark" : "light") : pref;
}

/** Mirrors the resolved theme onto <html data-theme>. */
export function useApplyTheme(): void {
  const theme = useResolvedTheme();
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
}

"use client";

import { useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "pi-codex-theme";

function readStoredTheme(): ThemePreference {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "system";
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (value === "light" || value === "dark" || value === "system") return value;
  } catch {
    /* 忽略隐私模式异常 */
  }
  return "system";
}

function systemPrefersDark(): boolean {
  try {
    if (typeof window === "undefined" || !window.matchMedia) return true;
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return true;
  }
}

function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === "system") return systemDark ? "dark" : "light";
  return preference;
}

/**
 * 主题管理：支持 system / light / dark 三态。
 * 仅更新 `#app` 的 `data-theme` 属性，不触碰 `:root` 变量。
 */
export function useTheme(): {
  preference: ThemePreference;
  theme: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
  toggleTheme: () => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readStoredTheme());
  const [systemDark, setSystemDark] = useState<boolean>(() => systemPrefersDark());

  const theme = resolveTheme(preference, systemDark);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    setSystemDark(query.matches);
    try {
      query.addEventListener("change", handler);
      return () => query.removeEventListener("change", handler);
    } catch {
      query.addListener(handler);
      return () => query.removeListener(handler);
    }
  }, []);

  useEffect(() => {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(THEME_STORAGE_KEY, preference);
      }
    } catch {
      /* 忽略持久化异常 */
    }
  }, [preference]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.getElementById("app");
    if (!root) return;
    root.setAttribute("data-theme", theme);
  }, [theme]);

  const setPreference = (next: ThemePreference) => {
    setPreferenceState(next);
  };

  const toggleTheme = () => {
    setPreferenceState(theme === "dark" ? "light" : "dark");
  };

  return { preference, theme, setPreference, toggleTheme };
}

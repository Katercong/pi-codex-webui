import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles/index.css";

const container = document.getElementById("app");

if (!container) {
  throw new Error("Root container #app not found");
}

/**
 * 首帧前就位主题属性，避免刷新时白屏闪烁。
 * 仅修改 #app 的 data-theme，不触碰 :root 颜色。
 */
try {
  const stored = window.localStorage.getItem("pi-codex-theme");
  const prefersLight =
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: light)").matches;
  const initial =
    stored === "light" || stored === "dark" ? stored : prefersLight ? "light" : "dark";
  container.setAttribute("data-theme", initial);
} catch {
  container.setAttribute("data-theme", "dark");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

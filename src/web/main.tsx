import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles/index.css";

const container = document.getElementById("root");

if (!container) {
  throw new Error("Root container #root not found");
}

/**
 * 挂载入口，主题属性由 AppProvider 统一维护在唯一 #app 根节点上。
 */
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

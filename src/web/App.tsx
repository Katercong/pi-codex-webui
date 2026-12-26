import { AppProvider } from "./state/AppProvider";
import { AppShell } from "./components/AppShell";

/**
 * Milestone 2 入口：引入设计令牌与三栏浮层圆角卡片壳。
 * Sidebar / Chat / Drawer / Overlays 将由 Milestone 3 依次挂入 AppShell 插槽。
 */
export default function App() {
  return (
    <AppProvider>
      <AppShell />
    </AppProvider>
  );
}

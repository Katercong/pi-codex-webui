import type { ConnectionState, DataMode, MemoryTier, WorkerStatus } from "@shared/index";

const dataMode: DataMode = "mock";
const connectionState: ConnectionState = "disconnected";
const memoryTier: MemoryTier = "low";
const workerStatus: WorkerStatus = "idle";

/**
 * Milestone 1 占位外壳：仅验证 `@shared` 路径别名、React 19 挂载与构建链路。
 * 后续阶段由 AppShell 三栏浮层卡片布局替换。
 */
export default function App() {
  return (
    <main>
      <h1>pi-codex-webui</h1>
      <p>前端工程骨架已就绪</p>
      <dl aria-label="工程状态">
        <div>
          <dt>数据源</dt>
          <dd>{dataMode === "mock" ? "本地契约" : "实时服务"}</dd>
        </div>
        <div>
          <dt>连接</dt>
          <dd>{connectionState === "connected" ? "已连接" : "未连接"}</dd>
        </div>
        <div>
          <dt>内存档位</dt>
          <dd>{memoryTier === "low" ? "低内存" : memoryTier === "standard" ? "标准" : "高内存"}</dd>
        </div>
        <div>
          <dt>Worker</dt>
          <dd>{workerStatus === "idle" ? "空闲" : "运行中"}</dd>
        </div>
      </dl>
    </main>
  );
}

"use client";

import { useEffect } from "react";

import "../../styles/drawer.css";

import { useApp, type DrawerTab } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";
import { ArtifactsTab } from "./ArtifactsTab";
import { FilesPreviewTab } from "./FilesPreviewTab";
import { GitChangesTab } from "./GitChangesTab";
import { JobsTab } from "./JobsTab";
import { PanelFrame } from "./PanelFrame";

/**
 * 右侧审查抽屉：顶部分段切换「变更」「文件」「任务」「产物」以及按需显示的「面板」。
 */
export function ReviewDrawer() {
  const { drawerTab, setDrawerTab, setDrawerOpen, changes, jobs, artifacts, panels, adHocPanel } = useApp();
  const hasPanels = panels.length > 0 || Boolean(adHocPanel);
  const activeJobCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;

  const visibleTabs: DrawerTab[] = ["changes", "files", "jobs", "artifacts"];
  if (hasPanels) visibleTabs.push("panel");
  const activeIndex = Math.max(0, visibleTabs.indexOf(drawerTab));

  useEffect(() => {
    if (drawerTab === "panel" && !hasPanels) {
      setDrawerTab("changes");
    }
  }, [drawerTab, hasPanels, setDrawerTab]);

  return (
    <div className="drawer-shell">
      <header className="drawer-head">
        <div
          className={`drawer-tabs${hasPanels ? " has-panel-tab" : ""}`}
          role="tablist"
          aria-label="审查抽屉视图"
          data-active-tab={drawerTab}
          style={
            {
              "--tab-count": String(visibleTabs.length),
              "--active-index": String(activeIndex),
            } as React.CSSProperties
          }
        >
          <span className="drawer-tab-thumb" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            className="drawer-tab"
            aria-selected={drawerTab === "changes"}
            onClick={() => setDrawerTab("changes")}
          >
            <span>变更</span>
            <span className="drawer-tab-count tnum">({changes.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            className="drawer-tab"
            aria-selected={drawerTab === "files"}
            onClick={() => setDrawerTab("files")}
          >
            <span>文件</span>
          </button>
          <button
            type="button"
            role="tab"
            className="drawer-tab"
            aria-selected={drawerTab === "jobs"}
            onClick={() => setDrawerTab("jobs")}
          >
            <span>任务</span>
            {activeJobCount > 0 && <span className="drawer-tab-count tnum">({activeJobCount})</span>}
          </button>
          <button
            type="button"
            role="tab"
            className="drawer-tab"
            aria-selected={drawerTab === "artifacts"}
            onClick={() => setDrawerTab("artifacts")}
          >
            <span>产物</span>
            {artifacts.length > 0 && <span className="drawer-tab-count tnum">({artifacts.length})</span>}
          </button>
          {hasPanels && (
            <button
              type="button"
              role="tab"
              className="drawer-tab"
              aria-selected={drawerTab === "panel"}
              onClick={() => setDrawerTab("panel")}
            >
              <span>面板</span>
            </button>
          )}
        </div>

        <button
          type="button"
          className="icon-btn"
          aria-label="关闭审查面板"
          title="关闭面板"
          onClick={() => setDrawerOpen(false)}
        >
          <IconClose />
        </button>
      </header>

      <div className="drawer-body">
        {drawerTab === "changes" ? (
          <GitChangesTab />
        ) : drawerTab === "files" ? (
          <FilesPreviewTab />
        ) : drawerTab === "jobs" ? (
          <JobsTab />
        ) : drawerTab === "artifacts" ? (
          <ArtifactsTab />
        ) : (
          <PanelFrame />
        )}
      </div>
    </div>
  );
}

export default ReviewDrawer;

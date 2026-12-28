"use client";

import { useEffect } from "react";

import "../../styles/drawer.css";

import { useApp } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";
import { FilesPreviewTab } from "./FilesPreviewTab";
import { GitChangesTab } from "./GitChangesTab";
import { PanelFrame } from "./PanelFrame";

/**
 * 右侧审查抽屉：顶部分段切换「变更审查 (N)」「文件与图片」以及按需显示的「扩展面板」。
 */
export function ReviewDrawer() {
  const { drawerTab, setDrawerTab, setDrawerOpen, changes, panels, adHocPanel } = useApp();
  const hasPanels = panels.length > 0 || Boolean(adHocPanel);

  const visibleTabs: Array<"changes" | "files" | "panel"> = ["changes", "files"];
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
            <span>变更审查</span>
            <span className="drawer-tab-count tnum">({changes.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            className="drawer-tab"
            aria-selected={drawerTab === "files"}
            onClick={() => setDrawerTab("files")}
          >
            <span>文件与图片</span>
          </button>
          {hasPanels && (
            <button
              type="button"
              role="tab"
              className="drawer-tab"
              aria-selected={drawerTab === "panel"}
              onClick={() => setDrawerTab("panel")}
            >
              <span>扩展面板</span>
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
        ) : (
          <PanelFrame />
        )}
      </div>
    </div>
  );
}

export default ReviewDrawer;

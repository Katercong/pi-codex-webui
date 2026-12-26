"use client";

import "../../styles/drawer.css";

import { useApp } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";
import { FilesPreviewTab } from "./FilesPreviewTab";
import { GitChangesTab } from "./GitChangesTab";

/**
 * 右侧审查抽屉：顶部分段切换「变更审查 (N)」与「文件与图片」，带滑动指示块与关闭按钮。
 */
export function ReviewDrawer() {
  const { drawerTab, setDrawerTab, setDrawerOpen, changes } = useApp();

  return (
    <div className="drawer-shell">
      <header className="drawer-head">
        <div
          className="drawer-tabs"
          role="tablist"
          aria-label="审查抽屉视图"
          data-active-tab={drawerTab}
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

      <div className="drawer-body">{drawerTab === "changes" ? <GitChangesTab /> : <FilesPreviewTab />}</div>
    </div>
  );
}

export default ReviewDrawer;

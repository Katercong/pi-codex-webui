"use client";

import { IconImage, IconMention, IconSlash } from "../ui/Icons";

export interface PlusMenuProps {
  onUploadImage: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  onClose: () => void;
}

export function PlusMenu({
  onUploadImage,
  onInsertMention,
  onInsertSlash,
  onClose,
}: PlusMenuProps) {
  return (
    <div className="composer-popover plus-menu" role="menu" aria-label="添加内容">
      <button
        type="button"
        className="plus-menu-item"
        role="menuitem"
        onClick={() => {
          onUploadImage();
          onClose();
        }}
      >
        <IconImage width={15} height={15} />
        <span>上传图片</span>
      </button>
      <button
        type="button"
        className="plus-menu-item"
        role="menuitem"
        onClick={() => {
          onInsertMention();
          onClose();
        }}
      >
        <IconMention width={15} height={15} />
        <span>引用工作区文件 @</span>
      </button>
      <button
        type="button"
        className="plus-menu-item"
        role="menuitem"
        onClick={() => {
          onInsertSlash();
          onClose();
        }}
      >
        <IconSlash width={15} height={15} />
        <span>调用命令与技能 /</span>
      </button>
    </div>
  );
}

export default PlusMenu;

"use client";

import { IconImage, IconMention, IconSlash } from "../ui/Icons";

export interface PlusMenuProps {
  mobile?: boolean;
  enterSends?: boolean;
  onChangeEnter?: () => void;
  onUploadImage: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  onClose: () => void;
}

export function PlusMenu({
  mobile,
  enterSends,
  onChangeEnter,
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
        <span>上传文件与图片</span>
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
      {mobile && (
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={enterSends}
          className="plus-menu-item"
          onClick={onChangeEnter}
        >
          回车发送<span style={{ marginLeft: "auto" }}>{enterSends ? "已开启" : "已关闭"}</span>
        </button>
      )}
    </div>
  );
}

export default PlusMenu;

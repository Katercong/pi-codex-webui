import { useRef, useState, useEffect } from "react";
import { useApp } from "../../state/AppProvider";

export function SessionTitleInput({
  id,
  title,
  header = false,
  onFinish,
}: {
  id: string;
  title: string;
  header?: boolean;
  onFinish: (saved: boolean) => void;
}) {
  const { renameSession } = useApp();
  const [draft, setDraft] = useState(title);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const committed = useRef(false);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  async function commit() {
    if (committed.current) return;
    committed.current = true;
    const next = draft.trim();
    if (!next || next === title) {
      onFinish(false);
      return;
    }
    setSaving(true);
    if (await renameSession(id, next)) onFinish(true);
    else {
      committed.current = false;
      setSaving(false);
      input.current?.focus();
    }
  }
  return (
    <input
      ref={input}
      readOnly={saving}
      value={draft}
      className={header ? "session-title-input" : "thread-rename-input"}
      aria-label={header ? "编辑会话标题" : "重命名会话"}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || e.keyCode === 229 || saving) return;
        if (e.key === "Enter") {
          e.preventDefault();
          void commit();
        }
        if (e.key === "Escape") {
          e.preventDefault();
          committed.current = true;
          onFinish(false);
        }
      }}
    />
  );
}

import { Fragment, useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { mod, modClick, shift } from "../lib/shortcuts";
import { Dialog } from "./ui";

interface KeyboardShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

const shortcuts = [
  { keys: `${mod}N`, description: "New note" },
  { keys: `${mod}K`, description: "Search" },
  { keys: `${mod}E`, description: "Edit mode" },
  { keys: `${mod}${shift}E`, description: "Preview mode" },
  { keys: `${mod}${shift}T`, description: "Toggle theme" },
  { keys: `${mod}\\`, description: "Toggle sidebar" },
  { keys: "↑ ↓", description: "Previous or next note in the list" },
  { keys: `${mod}${shift}F`, description: "Format" },
  { keys: "[[", description: "Link a note (in the editor)" },
  {
    keys: modClick,
    description: "Open a note link in the editor",
  },
  // The desktop app's own menu handles these. In a browser they belong to it.
  ...(isTauri()
    ? [
        { keys: `${mod}O`, description: "Import Markdown file" },
        { keys: `${mod}S`, description: "Export this note" },
      ]
    : []),
  { keys: `${mod}/`, description: "Keyboard shortcuts" },
  { keys: "Esc", description: "Close a dialog or search" },
];

export default function KeyboardShortcutsDialog({
  open,
  onClose,
}: KeyboardShortcutsDialogProps) {
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <Dialog title="Keyboard shortcuts" onDismiss={onClose}>
      <dl className="mt-4 grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm">
        {shortcuts.map((s) => (
          <Fragment key={s.keys}>
            <dt>{s.description}</dt>
            <dd className="text-right">
              <kbd className="font-sans text-xs text-ink-quiet">{s.keys}</kbd>
            </dd>
          </Fragment>
        ))}
      </dl>
    </Dialog>
  );
}

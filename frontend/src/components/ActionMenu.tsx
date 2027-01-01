import { useEffect, useRef, useState } from "react";
import { Ellipsis, type LucideIcon } from "lucide-react";
import { IconButton } from "./ui";

export interface MenuAction {
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}

// The header's menu. `null` separates groups.
export default function ActionMenu({ items }: { items: Array<MenuAction | null> }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const enabled = () => [
    ...(root.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? []),
  ];
  // Focus returns to the button first, so a dialog the action opens can give
  // it back there.
  const close = () => {
    trigger.current?.focus();
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    enabled()[0]?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    // Tab moves on from the button, and app shortcuts act on the page.
    if (e.key === "Tab" || ((e.metaKey || e.ctrlKey) && !["Meta", "Control"].includes(e.key))) {
      close();
      return;
    }
    const items = enabled();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: (at + 1) % items.length,
      ArrowUp: (at <= 0 ? items.length : at) - 1,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    items[next]?.focus();
  };

  return (
    <div ref={root} className="relative">
      <IconButton
        ref={trigger}
        onClick={() => setOpen((v) => !v)}
        label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        on={open}
      >
        <Ellipsis size={16} />
      </IconButton>
      {open && (
        <div
          role="menu"
          aria-label="More actions"
          onKeyDown={onKeyDown}
          className="absolute right-0 top-full mt-1 w-64 rounded-lg border border-ink-line bg-ink-bg p-1 shadow-float"
        >
          {items.map((item, i) =>
            item ? (
              <button
                key={item.label}
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
                className="flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-sm outline-none enabled:hover:bg-ink-selected enabled:hover:text-ink-text focus:bg-ink-selected focus:text-ink-text disabled:opacity-50"
              >
                <item.icon size={14} className="shrink-0 text-ink-quiet" />
                {item.label}
                {item.shortcut && (
                  <kbd className="ml-auto font-sans text-xs text-ink-quiet">{item.shortcut}</kbd>
                )}
              </button>
            ) : (
              <div key={i} role="separator" className="my-1 border-t border-ink-line" />
            ),
          )}
        </div>
      )}
    </div>
  );
}

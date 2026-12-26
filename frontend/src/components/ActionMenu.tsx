import { useEffect, useRef, useState } from "react";
import { Ellipsis, type LucideIcon } from "lucide-react";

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
      <button
        ref={trigger}
        onClick={() => setOpen((v) => !v)}
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
        className={`block rounded p-1.5 text-ink-text-muted transition-colors hover:bg-ink-bg-secondary hover:text-ink-text-tertiary ${open ? "bg-ink-bg-secondary" : ""}`}
      >
        <Ellipsis size={16} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="More actions"
          onKeyDown={onKeyDown}
          className="absolute right-0 top-full mt-1 w-64 rounded-lg border border-ink-border-strong bg-ink-bg-primary p-1 shadow-2xl"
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
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-ink-text-secondary outline-none hover:bg-ink-bg-secondary focus:bg-ink-bg-secondary disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <item.icon size={14} className="shrink-0 text-ink-text-muted" />
                {item.label}
                {item.shortcut && (
                  <kbd className="ml-auto text-xs text-ink-text-faint">{item.shortcut}</kbd>
                )}
              </button>
            ) : (
              <div key={i} role="separator" className="my-1 border-t border-ink-border" />
            ),
          )}
        </div>
      )}
    </div>
  );
}

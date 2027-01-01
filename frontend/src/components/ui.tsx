import { useEffect, useId, useRef } from "react";

// The shared controls. Use these before writing classes for a new button or
// dialog, so sizes, focus and disabled states stay the same everywhere.

type ButtonProps = React.ComponentProps<"button">;

const buttonLooks = {
  plain: "text-ink-body enabled:hover:bg-ink-raised enabled:hover:text-ink-text enabled:active:bg-ink-selected",
  main: "bg-ink-accent text-ink-on-accent enabled:hover:bg-ink-accent-hover",
  danger: "bg-ink-danger text-ink-on-danger enabled:hover:bg-ink-danger-hover",
};

/** A button with words. Use one `main` or `danger` at a time. */
export function Button({
  look = "plain",
  className = "",
  ...props
}: ButtonProps & { look?: keyof typeof buttonLooks }) {
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors disabled:opacity-50 ${buttonLooks[look]} ${className}`}
    />
  );
}

/** A small action inside a list, a notice or a dialog's text. */
export function TextButton({
  quiet = false,
  className = "",
  ...props
}: ButtonProps & { quiet?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1 text-xs enabled:hover:underline disabled:opacity-50 ${
        quiet ? "text-ink-quiet" : "text-ink-accent-text"
      } ${className}`}
    />
  );
}

/** An icon with no words: 28px, or 24px inside a row. Always give it a name. */
export function IconButton({
  label,
  hint,
  small = false,
  on = false,
  className = "",
  ...props
}: Omit<ButtonProps, "aria-label" | "title"> & {
  label: string;
  /** The tooltip, when it says more than the name, such as a shortcut. */
  hint?: string;
  small?: boolean;
  on?: boolean;
}) {
  return (
    <button
      type="button"
      {...props}
      aria-label={label}
      title={hint ?? label}
      className={`relative inline-flex shrink-0 items-center justify-center rounded-lg transition-colors enabled:hover:bg-ink-raised enabled:hover:text-ink-text disabled:opacity-50 ${
        small ? "h-6 min-w-6" : "h-7 min-w-7 px-1"
      } ${on ? "bg-ink-selected text-ink-text" : "text-ink-quiet"} ${className}`}
    />
  );
}

/** A choice between a few views. Pass the buttons as children. */
export const segment = (on: boolean) =>
  `inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs transition-colors ${
    on ? "bg-ink-selected text-ink-text" : "text-ink-quiet hover:text-ink-text"
  }`;

/** A text field, 32px tall. */
export const field =
  "h-8 min-w-0 rounded-lg border border-ink-edge bg-ink-bg px-3 text-sm text-ink-text";

/** Keep Tab inside a dialog. Call it from the dialog's `onKeyDown`. */
export function keepTabInside(e: React.KeyboardEvent, root: HTMLElement | null) {
  if (e.key !== "Tab" || !root) return;
  const items = [
    ...root.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex='0']",
    ),
  ].filter((el) => el.checkVisibility());
  const first = items[0];
  const last = items[items.length - 1];
  const at = document.activeElement;
  if (!first) e.preventDefault();
  else if (e.shiftKey && (at === first || at === root)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && at === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * A modal dialog with a title. It starts with focus inside, keeps it there and
 * gives it back. The caller handles Escape, because some steps can't be
 * dismissed, and focuses a control in an effect if one should start.
 */
export function Dialog({
  title,
  onDismiss,
  width = "max-w-sm",
  role = "dialog",
  children,
  ...data
}: Omit<React.ComponentProps<"div">, "title" | "role"> & {
  title: string;
  /** Called for a click outside. Leave out while a step can't be dismissed. */
  onDismiss?: () => void;
  width?: string;
  role?: "dialog" | "alertdialog";
}) {
  const titleId = useId();
  const root = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(document.activeElement);
  useEffect(() => {
    if (!root.current?.contains(document.activeElement)) root.current?.focus();
    const previous = returnFocus.current;
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-ink-scrim" onClick={onDismiss} aria-hidden />
      <div
        {...data}
        ref={root}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(e) => keepTabInside(e, root.current)}
        className={`relative mx-4 max-h-[90vh] w-full overflow-y-auto rounded-xl border border-ink-line bg-ink-bg p-6 shadow-float outline-none ${width}`}
      >
        <h3 id={titleId} className="text-lg font-semibold text-ink-text">
          {title}
        </h3>
        {children}
      </div>
    </div>
  );
}

/** The row of buttons that ends a dialog. */
export function DialogButtons({ children }: { children: React.ReactNode }) {
  return <div className="mt-6 flex flex-wrap justify-end gap-2">{children}</div>;
}

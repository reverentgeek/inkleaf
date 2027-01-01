import { useEffect } from "react";
import { X } from "lucide-react";
import { useAppStore } from "../stores/appStore";
import { IconButton, TextButton } from "./ui";

const AUTO_DISMISS_MS = 6000;

// Single transient toast anchored bottom-center. Used for the undo prompt after
// moving a note to the trash; auto-dismisses after a few seconds.
export default function Toast() {
  const toast = useAppStore((s) => s.toast);
  const dismissToast = useAppStore((s) => s.dismissToast);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(dismissToast, AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [toast, dismissToast]);

  if (!toast) return null;

  return (
    <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2">
      <div className="flex items-center gap-2 rounded-lg border border-ink-line bg-ink-bg py-2 pl-4 pr-2 shadow-float">
        <span className="text-sm">{toast.message}</span>
        {toast.actionLabel && toast.onAction && (
          <TextButton
            onClick={() => {
              toast.onAction?.();
              dismissToast();
            }}
          >
            {toast.actionLabel}
          </TextButton>
        )}
        <IconButton small label="Dismiss" onClick={dismissToast}>
          <X size={14} />
        </IconButton>
      </div>
    </div>
  );
}

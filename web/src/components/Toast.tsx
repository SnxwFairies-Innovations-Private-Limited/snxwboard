import { useCallback, useEffect, useState } from 'react';
import type { ShowToast } from '../lib/useCompanyTasks';

interface ToastMessage {
  text: string;
  undo?: () => void;
}

export function useToast(): { toast: ToastMessage | null; showToast: ShowToast; hideToast: () => void } {
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const showToast = useCallback<ShowToast>((text, undo) => setToast({ text, undo }), []);
  const hideToast = useCallback(() => setToast(null), []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(hideToast, toast.undo ? 7000 : 3200);
    return () => clearTimeout(timer);
  }, [toast, hideToast]);

  return { toast, showToast, hideToast };
}

export function Toast({ toast, onHide }: { toast: ToastMessage | null; onHide: () => void }) {
  if (!toast) return null;
  return (
    <div
      role="status"
      className="btn-secondary fixed right-4 bottom-20 z-40 flex items-center gap-3 rounded-xl px-4 py-2.5 text-xs font-medium shadow-lg md:bottom-6"
    >
      <span>{toast.text}</span>
      {toast.undo && (
        <button
          type="button"
          onClick={() => {
            toast.undo?.();
            onHide();
          }}
          className="-my-1 rounded-lg border border-current/40 px-2.5 py-1 font-semibold"
        >
          Undo
        </button>
      )}
    </div>
  );
}

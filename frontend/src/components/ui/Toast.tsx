import React, { createContext, useCallback, useContext, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { ApiError } from '../../lib/api';

type ToastKind = 'success' | 'error' | 'warning' | 'info';

interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  detail?: string;
}

interface ToastContextValue {
  pushToast: (kind: ToastKind, title: string, detail?: string) => void;
  pushError: (err: unknown, fallbackTitle?: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

let seq = 1;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const remove = useCallback((id: number) => {
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (kind: ToastKind, title: string, detail?: string) => {
      const id = seq++;
      setItems((prev) => [...prev.slice(-4), { id, kind, title, detail }]);
      window.setTimeout(() => remove(id), kind === 'error' ? 7000 : 4200);
    },
    [remove],
  );

  const pushError = useCallback(
    (err: unknown, fallbackTitle = '操作失败') => {
      if (err instanceof ApiError) {
        const prefix = err.status > 0 ? `[HTTP ${err.status} · ${err.code}]` : `[${err.code}]`;
        const extra =
          err.errors.length > 0
            ? `${err.message}（共 ${err.errors.length} 项明细）`
            : err.message;
        pushToast('error', `${fallbackTitle} ${prefix}`, extra);
      } else if (err instanceof Error) {
        pushToast('error', fallbackTitle, err.message);
      } else {
        pushToast('error', fallbackTitle, String(err));
      }
    },
    [pushToast],
  );

  return (
    <ToastContext.Provider value={{ pushToast, pushError }}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed bottom-5 right-5 z-[90] flex w-[min(92vw,390px)] flex-col gap-2.5"
      >
        {items.map((t) => {
          const styles: Record<ToastKind, string> = {
            success: 'border-black/[0.08] bg-white/92 text-ink',
            error: 'border-[#d70015]/20 bg-white/95 text-ink',
            warning: 'border-[#b25000]/20 bg-white/95 text-ink',
            info: 'border-black/[0.08] bg-white/92 text-ink',
          };
          const Icon =
            t.kind === 'success'
              ? CheckCircle2
              : t.kind === 'error'
                ? XCircle
                : t.kind === 'warning'
                  ? AlertTriangle
                  : Info;
          const iconColor =
            t.kind === 'success'
              ? 'text-[#248a3d]'
              : t.kind === 'error'
                ? 'text-[#d70015]'
                : t.kind === 'warning'
                  ? 'text-[#b25000]'
                  : 'text-[#0071e3]';
          return (
            <div
              key={t.id}
              role="status"
              className={`pointer-events-auto flex items-start gap-3 rounded-[16px] border px-4 py-3 shadow-apple-lg backdrop-blur-xl ${styles[t.kind]}`}
            >
              <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`} />
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-semibold leading-snug break-words text-ink">
                  {t.title}
                </div>
                {t.detail && (
                  <div className="mt-0.5 text-[12px] leading-relaxed text-[#636366] break-words">
                    {t.detail}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => remove(t.id)}
                aria-label="关闭通知"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#86868b] transition-colors hover:bg-black/[0.06] hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}

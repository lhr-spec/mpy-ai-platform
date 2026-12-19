import { AlertCircle, X } from 'lucide-react';
import { ApiError } from '../../lib/api';

interface ErrorBannerProps {
  error: ApiError | string | null;
  onDismiss?: () => void;
  action?: React.ReactNode;
  className?: string;
}

export function ErrorBanner({ error, onDismiss, action, className = '' }: ErrorBannerProps) {
  if (!error) return null;

  const isApi = error instanceof ApiError;
  const status = isApi ? error.status : null;
  const code = isApi ? error.code : 'ERROR';
  const message = isApi ? error.message : error;
  const details = isApi ? error.errors : [];

  const isWarn = status === 429 || status === 502;
  const statusTone = isWarn
    ? 'border-[#b25000]/22 bg-[#ff9500]/[0.08] text-[#5e2c00]'
    : 'border-[#d70015]/20 bg-[#ff3b30]/[0.065] text-[#6e000b]';

  return (
    <div
      role="alert"
      className={`rounded-[14px] border px-4 py-3 text-xs ${statusTone} ${className}`}
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle
          className={`mt-0.5 h-4 w-4 shrink-0 ${isWarn ? 'text-[#b25000]' : 'text-[#d70015]'}`}
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {status !== null && status > 0 && (
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold text-white ${
                  isWarn ? 'bg-[#b25000]' : 'bg-[#d70015]'
                }`}
              >
                HTTP {status}
              </span>
            )}
            <span className="inline-flex items-center rounded-full border border-black/[0.08] bg-white/85 px-2 py-0.5 font-mono text-[10.5px] font-medium text-ink">
              {code}
            </span>
            <span className="font-medium break-words">{message}</span>
          </div>
          {details.length > 0 && (
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4 opacity-90">
              {details.map((item, idx) => (
                <li key={idx} className="break-words">
                  {item.path && (
                    <code className="mr-1 rounded bg-white/85 px-1.5 py-0.5 font-mono text-[11px] text-ink">
                      {item.path}
                    </code>
                  )}
                  {item.node_id && (
                    <code className="mr-1 rounded bg-white/85 px-1.5 py-0.5 font-mono text-[11px] text-ink">
                      节点:{item.node_id}
                    </code>
                  )}
                  {item.message}
                </li>
              ))}
            </ul>
          )}
          {action && <div className="pt-1">{action}</div>}
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="关闭错误提示"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full opacity-70 transition-colors hover:bg-black/[0.06] hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

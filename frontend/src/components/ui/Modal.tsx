import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  children: React.ReactNode;
  footer?: React.ReactNode;
  closeOnBackdrop?: boolean;
}

const SIZE_CLASSES: Record<NonNullable<ModalProps['size']>, string> = {
  sm: 'w-[min(92vw,440px)]',
  md: 'w-[min(92vw,600px)]',
  lg: 'w-[min(94vw,820px)]',
  xl: 'w-[min(95vw,1040px)]',
};

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  size = 'md',
  children,
  footer,
  closeOnBackdrop = true,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutsideRef = useRef(false);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      onClose();
    };

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (!closeOnBackdrop) return;
      pressedOutsideRef.current = isOutside(e);
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (!closeOnBackdrop) return;
      if (pressedOutsideRef.current && isOutside(e)) {
        dialog.close();
      }
      pressedOutsideRef.current = false;
    };

    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);
    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
    };
  }, [closeOnBackdrop, onClose]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      style={{ backgroundColor: '#ffffff' }}
      className={`${SIZE_CLASSES[size]} rounded-[20px] border border-black/[0.09] bg-white text-ink shadow-apple-lg overflow-hidden`}
    >
      <div className="relative z-10 flex max-h-[88vh] flex-col bg-white" style={{ backgroundColor: '#ffffff' }}>
        <div className="flex items-start justify-between gap-4 border-b border-black/[0.06] bg-[#fbfbfd] px-6 py-4">
          <div className="min-w-0">
            <h1 id={titleId} className="text-[16px] font-semibold tracking-[-0.02em] text-ink truncate">
              {title}
            </h1>
            {subtitle && (
              <p className="mt-0.5 text-[12px] text-[#636366] break-words">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => ref.current?.close()}
            aria-label="关闭对话框"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-black/[0.05] text-[#636366] transition-colors hover:bg-black/[0.1] hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto bg-white px-6 py-5" style={{ backgroundColor: '#ffffff' }}>{children}</div>

        {footer && (
          <div className="flex items-center justify-end gap-2.5 border-t border-black/[0.06] bg-[#fbfbfd] px-6 py-3.5">
            {footer}
          </div>
        )}
      </div>
    </dialog>
  );
}

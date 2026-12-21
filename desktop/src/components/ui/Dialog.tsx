import { useEffect, useRef, type ReactNode } from "react";

type DialogProps = {
  open: boolean;
  labelledBy: string;
  describedBy?: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
};

/**
 * Accessible modal primitive built on native HTML <dialog> (showModal, ::backdrop, Escape handling).
 * Restores keyboard focus to the triggering element on close.
 */
export function Dialog({
  open,
  labelledBy,
  describedBy,
  busy = false,
  onClose,
  children,
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!openerRef.current && document.activeElement instanceof HTMLElement) {
        openerRef.current = document.activeElement;
      }
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          // fallback if already open in an unusual webview state
        }
      }
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open && openerRef.current) {
      const target = openerRef.current;
      openerRef.current = null;
      if (target.isConnected) target.focus();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="ui-dialog"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onClose();
      }}
    >
      <div className="ui-dialog__panel">{children}</div>
    </dialog>
  );
}

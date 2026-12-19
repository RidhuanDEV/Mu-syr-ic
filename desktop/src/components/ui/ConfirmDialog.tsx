import { useEffect, useId, useRef } from "react";
import { Button } from "./Button";

export type DialogAction = {
  label: string;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
};

type Props = {
  open: boolean;
  title: string;
  description: string;
  detail?: string | null;
  error?: string | null;
  cancelLabel: string;
  actions: readonly DialogAction[];
  busy?: boolean;
  onClose: () => void;
};

/**
 * Accessible confirmation modal built on native HTML <dialog> (showModal, ::backdrop, Escape handling).
 * Restores keyboard focus to the triggering element on close.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  detail,
  error,
  cancelLabel,
  actions,
  busy = false,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          // fallback if already open in an unusual webview state
        }
      }
    } else if (el.open) {
      el.close();
      openerRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="ui-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onClose();
      }}
    >
      <div className="ui-dialog__panel">
        <h3 id={titleId} className="ui-dialog__title">{title}</h3>
        <p id={descId} className="ui-dialog__desc">{description}</p>
        {detail && <p className="ui-dialog__detail muted num">{detail}</p>}
        {error && <p className="error ui-dialog__error" role="alert">{error}</p>}
        <div className="ui-dialog__actions">
          <Button variant="ghost" disabled={busy} onClick={onClose}>{cancelLabel}</Button>
          {actions.map((action) => (
            <Button
              key={action.label}
              variant={action.variant ?? "primary"}
              busy={action.busy}
              disabled={busy || action.disabled}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
          ))}
        </div>
      </div>
    </dialog>
  );
}

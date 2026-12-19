import { useId } from "react";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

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
 * Accessible confirmation modal built on the shared native HTML <dialog> primitive.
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
  const titleId = useId();
  const descId = useId();

  return (
    <Dialog open={open} labelledBy={titleId} describedBy={descId} busy={busy} onClose={onClose}>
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
    </Dialog>
  );
}

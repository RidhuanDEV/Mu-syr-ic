import type { ButtonHTMLAttributes } from "react";

// "row": a full-width list item that selects something (album list).
type Variant = "primary" | "secondary" | "ghost" | "row" | "danger";

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> & {
  variant?: Variant;
  busy?: boolean;
};

export function Button({ variant = "secondary", busy = false, type = "button", disabled, children, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={`ui-button ui-button--${variant}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {children}
    </button>
  );
}

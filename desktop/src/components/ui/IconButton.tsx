import type { ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./Icon";

type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "children" | "aria-label"> & {
  icon: IconName;
  /** Accessible name, also shown as the tooltip. Required: an icon alone has no name. */
  label: string;
  size?: "md" | "lg";
  /** For toggles (shuffle, loop, lyrics): announced as pressed and drawn in the accent color. */
  pressed?: boolean;
  tone?: "default" | "danger";
};

export function IconButton({ icon, label, size = "md", pressed, tone = "default", type = "button", ...rest }: IconButtonProps) {
  return (
    <button {...rest} type={type}
      className={`ui-icon-button ui-icon-button--${size}${tone === "danger" ? " ui-icon-button--danger" : ""}`}
      aria-label={label} title={label} aria-pressed={pressed}>
      <Icon name={icon} size={size === "lg" ? 26 : 20} />
    </button>
  );
}

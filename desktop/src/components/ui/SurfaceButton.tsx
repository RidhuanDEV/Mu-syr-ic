import type { ButtonHTMLAttributes, Ref } from "react";

type SurfaceButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: Ref<HTMLButtonElement>;
};

/**
 * Shared button primitive for specialized chrome/chip/preview controls whose layout is styled
 * via component-scoped classes outside the standard Button/IconButton variants.
 */
export function SurfaceButton({ type = "button", ref, ...rest }: SurfaceButtonProps) {
  return <button {...rest} ref={ref} type={type} />;
}

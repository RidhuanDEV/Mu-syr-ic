import { useId, type InputHTMLAttributes } from "react";

type TextFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id" | "type"> & {
  label: string;
  hideLabel?: boolean;
  type?: "text" | "search" | "email" | "password" | "url";
  /** One short line under the field, read by screen readers with it (aria-describedby). */
  hint?: string;
};

export function TextField({ label, hideLabel = false, type = "text", hint, ...rest }: TextFieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="ui-field">
      <label htmlFor={id} className={hideLabel ? "visually-hidden" : "ui-field__label"}>
        {label}
      </label>
      <input {...rest} id={id} type={type} className="ui-field__input" aria-describedby={hint ? hintId : undefined} />
      {hint && <span id={hintId} className="ui-field__hint">{hint}</span>}
    </div>
  );
}

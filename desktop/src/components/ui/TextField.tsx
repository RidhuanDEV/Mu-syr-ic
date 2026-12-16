import { useId, type InputHTMLAttributes } from "react";

type TextFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id" | "type"> & {
  label: string;
  hideLabel?: boolean;
  type?: "text" | "search" | "email" | "password" | "url";
};

export function TextField({ label, hideLabel = false, type = "text", ...rest }: TextFieldProps) {
  const id = useId();
  return (
    <div className="ui-field">
      <label htmlFor={id} className={hideLabel ? "visually-hidden" : "ui-field__label"}>
        {label}
      </label>
      <input {...rest} id={id} type={type} className="ui-field__input" />
    </div>
  );
}

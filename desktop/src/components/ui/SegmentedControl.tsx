import { useId } from "react";

type Option<T extends string> = { value: T; label: string; hint?: string };

type SegmentedControlProps<T extends string> = {
  label: string;
  hideLabel?: boolean;
  value: T;
  options: readonly Option<T>[];
  disabled?: boolean;
  onChange: (value: T) => void;
};

// A radio group drawn as segments: arrow keys move between options, as screen readers expect.
export function SegmentedControl<T extends string>({ label, hideLabel = false, value, options, disabled = false, onChange }: SegmentedControlProps<T>) {
  const name = useId();
  return (
    <fieldset className="ui-segmented" disabled={disabled}>
      <legend className={hideLabel ? "visually-hidden" : "ui-field__label"}>{label}</legend>
      <div className="ui-segmented__track">
        {options.map((o) => (
          <label key={o.value} className="ui-segmented__option" data-checked={o.value === value || undefined}>
            <input type="radio" name={name} value={o.value} checked={o.value === value}
              onChange={() => onChange(o.value)} className="ui-segmented__input" />
            <span className="ui-segmented__label">{o.label}</span>
            {o.hint && <span className="ui-segmented__hint">{o.hint}</span>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

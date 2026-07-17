"use client";

/**
 * A select that submits its enclosing form on change — for controls that
 * read as toggles (tier, pause/activate). Without this, a changed select
 * silently never persists unless the user also finds the row's Save
 * button (the bug class that ate the operator's pause toggle).
 */
export function AutoSubmitSelect({
  name,
  defaultValue,
  options,
  className,
  title,
}: {
  name: string;
  defaultValue: string;
  options: Array<[value: string, label: string]>;
  className?: string;
  title?: string;
}) {
  return (
    <select
      name={name}
      defaultValue={defaultValue}
      title={title}
      onChange={(e) => e.currentTarget.form?.requestSubmit()}
      className={className}
    >
      {options.map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
}

/** Fields of forms. */
import type { ComponentChildren, RefObject } from 'preact';
import { useId, useState } from 'preact/hooks';
import { Button, IconButton } from './controls.tsx';
import { Icon } from './icon.tsx';

interface FieldProps {
  label: string;
  hint?: ComponentChildren;
  error?: string | undefined;
}

/** A label, a control and what there is to say about it. */
export function Field({
  label,
  hint,
  error,
  children,
}: FieldProps & {
  children: (attributes: {
    id: string;
    'aria-describedby'?: string;
    'aria-invalid'?: true;
  }) => ComponentChildren;
}) {
  const id = useId();
  const isDescribed = hint !== undefined || error !== undefined;
  return (
    <div class={`field${error ? ' has-error' : ''}`}>
      <label for={id}>{label}</label>
      {children({
        id,
        ...(isDescribed ? { 'aria-describedby': `${id}-hint` } : {}),
        ...(error ? { 'aria-invalid': true as const } : {}),
      })}
      {isDescribed && (
        <div class="field-hint" id={`${id}-hint`}>
          {error ? <span class="field-error">{error}</span> : hint}
        </div>
      )}
    </div>
  );
}

interface TextAttributes {
  name?: string;
  placeholder?: string | undefined;
  autocomplete?: string;
  autocapitalize?: 'none' | 'off';
  'data-autofocus'?: boolean;
}

/** A line of text. */
export function TextField({
  label,
  hint,
  error,
  value,
  onChange,
  suggestions,
  type = 'text',
  ...rest
}: FieldProps &
  TextAttributes & {
    type?: 'text' | 'password' | 'number' | 'search';
    value: string;
    onChange: (value: string) => void;
    /** What the browser offers while typing. Other texts are allowed too. */
    suggestions?: readonly string[] | undefined;
  }) {
  const list = useId();
  return (
    <Field label={label} hint={hint} error={error}>
      {(attributes) => (
        <>
          <input
            // The types of Preact know a different element for every type; all of these take the same attributes.
            type={type as 'text'}
            spellcheck={false}
            autocomplete="off"
            {...rest}
            {...attributes}
            value={value}
            {...(suggestions ? { list } : {})}
            onInput={(event) => onChange(event.currentTarget.value)}
          />
          {suggestions && (
            <datalist id={list}>
              {suggestions.slice(0, 500).map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          )}
        </>
      )}
    </Field>
  );
}

/** Narrows a list while typing. */
export const SearchField = ({
  label,
  placeholder = `${label}…`,
  value,
  onChange,
  onKeyDown,
  title,
  inputRef,
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  title?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}) => (
  <div class="search-field">
    <Icon name="search" />
    <input
      {...(inputRef ? { ref: inputRef } : {})}
      {...(onKeyDown ? { onKeyDown } : {})}
      type="search"
      aria-label={label}
      placeholder={placeholder}
      title={title}
      spellcheck={false}
      value={value}
      onInput={(event) => onChange(event.currentTarget.value)}
    />
  </div>
);

/** Several lines of text, such as a key or a certificate. */
export function TextArea({
  label,
  hint,
  error,
  value,
  onChange,
  rows = 5,
  ...rest
}: FieldProps &
  TextAttributes & {
    rows?: number;
    value: string;
    onChange: (value: string) => void;
  }) {
  return (
    <Field label={label} hint={hint} error={error}>
      {(attributes) => (
        <textarea
          spellcheck={false}
          autocomplete="off"
          {...rest}
          {...attributes}
          rows={rows}
          class="code-font"
          value={value}
          onInput={(event) => onChange(event.currentTarget.value)}
        />
      )}
    </Field>
  );
}

/** A choice from a list. */
export function SelectField({
  label,
  hint,
  error,
  value,
  options,
  onChange,
}: FieldProps & {
  value: string;
  options: readonly (string | { value: string; label: string })[];
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} hint={hint} error={error}>
      {(attributes) => (
        <select {...attributes} value={value} onChange={(event) => onChange(event.currentTarget.value)}>
          {options.map((option) => {
            const { value: key, label: text } =
              typeof option === 'string' ? { value: option, label: option } : option;
            return (
              <option key={key} value={key}>
                {text}
              </option>
            );
          })}
        </select>
      )}
    </Field>
  );
}

/** Something that is on or off. */
export function CheckField({
  label,
  hint,
  checked,
  onChange,
  isDisabled = false,
}: {
  label: ComponentChildren;
  hint?: ComponentChildren;
  checked: boolean;
  onChange: (checked: boolean) => void;
  isDisabled?: boolean;
}) {
  const id = useId();
  return (
    <div class="check-field">
      <input
        type="checkbox"
        id={id}
        checked={checked}
        disabled={isDisabled}
        {...(hint ? { 'aria-describedby': `${id}-hint` } : {})}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <label for={id}>{label}</label>
      {hint && (
        <div class="field-hint" id={`${id}-hint`}>
          {hint}
        </div>
      )}
    </div>
  );
}

/** Fields that belong together. */
export const FieldGroup = ({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: ComponentChildren;
  children: ComponentChildren;
}) => (
  <fieldset class="field-group">
    <legend>{title}</legend>
    {hint && <p class="field-hint">{hint}</p>}
    {children}
  </fieldset>
);

/** A column of a {@link RowsEditor}. */
interface EditorColumn<T> {
  label: string;
  render: (row: T, onChange: (row: T) => void, attributes: { 'aria-label': string }) => ComponentChildren;
  /** Share of the width. */
  grow?: number;
}

/** Edits one text of the rows. */
export const textColumn = <K extends string, T extends { readonly [key in K]?: string }>(
  key: K,
  label: string,
  attributes: { placeholder?: string; list?: string } = {},
): EditorColumn<T> => ({
  label,
  render: (row, onChange, name) => (
    <input
      {...attributes}
      {...name}
      type="text"
      spellcheck={false}
      value={row[key] ?? ''}
      onInput={(event) => onChange({ ...row, [key]: event.currentTarget.value })}
    />
  ),
});

/** A list of rows that can be added, changed and removed. */
export function RowsEditor<T>({
  title,
  hint,
  rows,
  empty,
  itemName,
  columns,
  onChange,
}: {
  title: string;
  hint?: ComponentChildren;
  rows: readonly T[];
  /** What a new row contains. */
  empty: T;
  /** What one row is called, as in "Add a parameter". */
  itemName: string;
  columns: readonly EditorColumn<T>[];
  onChange: (rows: readonly T[]) => void;
}) {
  const grid = {
    gridTemplateColumns: `${columns.map(({ grow = 1 }) => (grow === 0 ? 'auto' : `minmax(0, ${grow}fr)`)).join(' ')} auto`,
  };
  return (
    <FieldGroup title={title} hint={hint}>
      {rows.length > 0 && (
        <div class={`rows${columns.length > 2 ? ' rows-many' : ''}`}>
          <div class="rows-head" style={grid} aria-hidden="true">
            {columns.map(({ label }) => (
              <span key={label}>{label}</span>
            ))}
          </div>
          {rows.map((row, index) => (
            // Rows have no identity of their own; their position is what they are edited by.
            <div key={index} class="rows-row" style={grid}>
              {columns.map(({ label, render }) => (
                <span key={label} data-label={label}>
                  {render(row, (changed) => onChange(rows.with(index, changed)), {
                    'aria-label': `${label}, ${itemName} ${index + 1}`,
                  })}
                </span>
              ))}
              <IconButton
                label={`Remove ${itemName} ${index + 1}`}
                icon="trash"
                onClick={() => onChange(rows.toSpliced(index, 1))}
              />
            </div>
          ))}
        </div>
      )}
      <Button icon="add" onClick={() => onChange([...rows, empty])}>
        Add {/^[aeiou]/.test(itemName) ? 'an' : 'a'} {itemName}
      </Button>
    </FieldGroup>
  );
}

/** Pairs of names and values, such as labels. */
export function PairsEditor({
  title,
  hint,
  value,
  itemName,
  onChange,
}: {
  title: string;
  hint?: ComponentChildren;
  value: Readonly<Record<string, string>> | undefined;
  itemName: string;
  onChange: (value: Record<string, string>) => void;
}) {
  // Names are edited letter by letter, and may be the same for a moment, so the rows are kept as they are.
  const [rows, setRows] = useState<readonly (readonly [string, string])[]>(() => Object.entries(value ?? {}));
  const change = (next: readonly (readonly [string, string])[]): void => {
    setRows(next);
    onChange(
      Object.fromEntries(
        next.filter(([name]) => name.trim() !== '').map(([name, text]) => [name.trim(), text]),
      ),
    );
  };
  return (
    <RowsEditor<readonly [string, string]>
      title={title}
      hint={hint}
      rows={rows}
      empty={['', '']}
      itemName={itemName}
      onChange={change}
      columns={[
        {
          label: 'Name',
          render: ([name, text], set, attributes) => (
            <input
              {...attributes}
              type="text"
              spellcheck={false}
              value={name}
              onInput={(event) => set([event.currentTarget.value, text])}
            />
          ),
        },
        {
          label: 'Value',
          render: ([name, text], set, attributes) => (
            <input
              {...attributes}
              type="text"
              spellcheck={false}
              value={text}
              onInput={(event) => set([name, event.currentTarget.value])}
            />
          ),
        },
      ]}
    />
  );
}

/** A list of texts. */
export function TextsEditor({
  title,
  hint,
  value = [],
  itemName,
  label = 'Value',
  suggestions,
  onChange,
}: {
  title: string;
  hint?: ComponentChildren;
  value: readonly string[] | undefined;
  itemName: string;
  label?: string;
  suggestions?: readonly string[];
  onChange: (value: string[]) => void;
}) {
  const list = useId();
  return (
    <>
      <RowsEditor<string>
        title={title}
        hint={hint}
        rows={value}
        empty=""
        itemName={itemName}
        onChange={(rows) => onChange([...rows])}
        columns={[
          {
            label,
            render: (text, set, attributes) => (
              <input
                {...attributes}
                type="text"
                spellcheck={false}
                value={text}
                {...(suggestions ? { list } : {})}
                onInput={(event) => set(event.currentTarget.value)}
              />
            ),
          },
        ]}
      />
      {suggestions && (
        <datalist id={list}>
          {suggestions.slice(0, 500).map((item) => (
            <option key={item} value={item} />
          ))}
        </datalist>
      )}
    </>
  );
}

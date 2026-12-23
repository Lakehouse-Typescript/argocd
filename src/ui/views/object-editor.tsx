/** Edits an object of Argo CD that exists: with forms where there are some, or as YAML. */
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { errorMessage } from '../../errors.ts';
import { equalJson } from '../../json/index.ts';
import { notify } from '../browser.tsx';
import { useAction } from '../hooks.tsx';
import {
  type DocumentKind,
  type Documents,
  editablePart,
  editableText,
  readEditablePart,
  withChanges,
} from '../lib/documents.ts';
import { CodeEditor } from '../parts/code.tsx';
import { Button, Choice, RelativeTime } from '../parts/controls.tsx';
import { Notice } from '../parts/feedback.tsx';

/** What a person edits and what it was before. */
interface Draft<T> {
  readonly before: T;
  readonly after: T;
}

export function ObjectEditor<K extends DocumentKind>({
  kind,
  object,
  canEdit,
  tidy = (value) => value,
  problemOf = () => undefined,
  load,
  save,
  onSaved,
  form,
  note,
}: {
  kind: K;
  object: Documents[K];
  canEdit: boolean;
  /** Leaves out what forms leave behind. */
  tidy?: (value: Documents[K]) => Documents[K];
  /** What has to be changed before it can be saved. */
  problemOf?: (value: Documents[K]) => string | undefined;
  /** Gets the newest version. */
  load: () => Promise<Documents[K]>;
  save: (value: Documents[K]) => Promise<Documents[K]>;
  onSaved: (value: Documents[K]) => void;
  /** Without forms the object is edited as YAML only. */
  form?: (value: Documents[K], onChange: (value: Documents[K]) => void) => ComponentChildren;
  note?: ComponentChildren;
}) {
  const [draft, setDraft] = useState<Draft<Documents[K]>>();
  const [isText, setIsText] = useState(form === undefined);
  /** The text of the person. It may be broken, so it cannot be made from the draft. */
  const [text, setText] = useState<string>();
  const [textError, setTextError] = useState<string>();
  /** Counts how often the forms were filled again, because some of them keep unfinished input. */
  const [round, setRound] = useState(0);
  const { isRunning, error, run, reset } = useAction();
  const current = draft?.after ?? object;
  const isChanged =
    textError !== undefined ||
    (draft !== undefined && !equalJson(editablePart(tidy(draft.before)), editablePart(tidy(draft.after))));
  const problem = textError ?? (isChanged ? problemOf(current) : undefined);

  const change = (after: Documents[K]): void => {
    reset();
    setDraft({ before: draft?.before ?? object, after });
  };
  const changeText = (next: string): void => {
    setText(next);
    try {
      change(readEditablePart(kind, object, next));
      setTextError(undefined);
    } catch (failure) {
      setTextError(errorMessage(failure));
    }
  };
  const discard = (): void => {
    reset();
    setDraft(undefined);
    setText(undefined);
    setTextError(undefined);
    setRound(round + 1);
  };
  const submit = (): void => {
    if (!draft || problem !== undefined) return;
    run(async () => {
      onSaved(await save(withChanges(await load(), draft.before, tidy(draft.after))));
      notify(`Saved ${object.metadata.name}`);
      discard();
    });
  };
  const { creationTimestamp, namespace } = object.metadata;
  return (
    <fieldset class="configuration" disabled={!canEdit}>
      <legend class="hidden">Configuration of {object.metadata.name}</legend>
      <div class="inline">
        {form && (
          <Choice<'form' | 'yaml'>
            label="Edit as"
            value={isText ? 'yaml' : 'form'}
            options={[
              { value: 'form', label: 'Form' },
              { value: 'yaml', label: 'YAML' },
            ]}
            onChange={(value) => {
              // Broken text cannot be shown in forms.
              if (textError !== undefined) return;
              setText(undefined);
              setIsText(value === 'yaml');
            }}
          />
        )}
        <span class="muted">
          Created <RelativeTime time={creationTimestamp} />
          {namespace && ` in namespace ${namespace}`}
        </span>
      </div>
      {!canEdit && <Notice severity="info">You may look at this configuration, but not change it.</Notice>}
      {note}
      {error !== undefined && (
        <Notice severity="error" title="The configuration was not saved">
          <span class="long-text">{errorMessage(error)}</span>
        </Notice>
      )}
      {isText || !form ? (
        <CodeEditor
          label={`${kind} as YAML`}
          value={text ?? editableText(current)}
          error={textError}
          onChange={changeText}
        />
      ) : (
        <div class="configuration-form" key={round}>
          {form(current, change)}
        </div>
      )}
      {isChanged && (
        <section class="selection-bar" aria-label="Unsaved changes">
          <strong>{problem ?? 'Unsaved changes'}</strong>
          <Button
            look="primary"
            isBusy={isRunning}
            aria-disabled={problem !== undefined || undefined}
            onClick={submit}
          >
            Save
          </Button>
          <Button onClick={discard}>Discard</Button>
        </section>
      )}
    </fieldset>
  );
}

/** Creates an application, with a form or as YAML. */
import { useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import { errorMessage } from '../../errors.ts';
import { api, applicationLink, navigate, notify, settings } from '../browser.tsx';
import { useAction } from '../hooks.tsx';
import { documentText, readDocument } from '../lib/documents.ts';
import { newApplication, problemOf, tidyApplication } from '../lib/spec.ts';
import { CodeEditor } from '../parts/code.tsx';
import { Button, Choice } from '../parts/controls.tsx';
import { ConfirmDialog, Dialog, Notice } from '../parts/feedback.tsx';
import { TextField } from '../parts/form.tsx';
import { SpecForm } from './spec-form.tsx';

export function CreateDialog({ onClose }: { onClose: () => void }) {
  const [application, setApplication] = useState(newApplication);
  /** Set while the application is edited as YAML. */
  const [text, setText] = useState<string>();
  const [textError, setTextError] = useState<string>();
  const [wasSent, setSent] = useState(false);
  const [isLeaving, setLeaving] = useState(false);
  const { isRunning, error, run, reset } = useAction();
  const hasChanges =
    text !== undefined || application.metadata.name !== '' || application.spec.source?.repoURL !== '';
  const problem = text === undefined ? problemOf(application) : undefined;

  const changeText = (next: string): void => {
    setText(next);
    try {
      setApplication(readDocument('Application', next));
      setTextError(undefined);
    } catch (failure) {
      setTextError(errorMessage(failure));
    }
  };
  const submit = (): void => {
    setSent(true);
    if (problem !== undefined || textError !== undefined) return;
    run(async () => {
      const created = await api.post<Application>('/v1/applications', tidyApplication(application));
      notify(`Created ${created.metadata.name}`);
      navigate(applicationLink(created.metadata));
    });
  };
  const change = (next: Application): void => {
    reset();
    setApplication(next);
  };
  return (
    <Dialog
      title="New application"
      size="large"
      onClose={() => (hasChanges ? setLeaving(true) : onClose())}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={() => (hasChanges ? setLeaving(true) : onClose())}>Cancel</Button>
          <Button type="submit" look="primary" isBusy={isRunning}>
            Create
          </Button>
        </>
      }
    >
      <div class="stack">
        <Choice<'form' | 'yaml'>
          label="Edit as"
          value={text === undefined ? 'form' : 'yaml'}
          options={[
            { value: 'form', label: 'Form' },
            { value: 'yaml', label: 'YAML' },
          ]}
          onChange={(value) => {
            if (value === 'yaml') setText(documentText('Application', tidyApplication(application)));
            else if (textError === undefined) setText(undefined);
          }}
        />
        {error !== undefined && (
          <Notice severity="error" title="The application was not created">
            <span class="long-text">{errorMessage(error)}</span>
          </Notice>
        )}
        {wasSent && problem !== undefined && <Notice severity="error">{problem}</Notice>}
        {text === undefined ? (
          <>
            <section class="card stack" aria-label="General">
              <div class="field-row">
                <TextField
                  label="Name"
                  data-autofocus
                  value={application.metadata.name ?? ''}
                  onChange={(name) => change({ ...application, metadata: { ...application.metadata, name } })}
                />
                {settings().appsInAnyNamespaceEnabled && (
                  <TextField
                    label="Namespace of the application"
                    placeholder={settings().controllerNamespace}
                    value={application.metadata.namespace ?? ''}
                    onChange={(namespace) => {
                      const { namespace: _, ...metadata } = application.metadata;
                      change({
                        ...application,
                        metadata: namespace === '' ? metadata : { ...metadata, namespace },
                      });
                    }}
                  />
                )}
              </div>
            </section>
            <SpecForm spec={application.spec} onChange={(spec) => change({ ...application, spec })} />
          </>
        ) : (
          <CodeEditor label="Application as YAML" value={text} error={textError} onChange={changeText} />
        )}
      </div>
      {isLeaving && (
        <ConfirmDialog
          title="Throw away what you have entered?"
          action="Throw away"
          onConfirm={async () => onClose()}
          onClose={() => setLeaving(false)}
        />
      )}
    </Dialog>
  );
}

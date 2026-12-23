/** Edits a live object. */
import { useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { isObject, type JsonObject } from '../../json/index.ts';
import { createMergePatch } from '../../json/patch.ts';
import { parseYaml } from '../../yaml/index.ts';
import { notify } from '../browser.tsx';
import { useAction } from '../hooks.tsx';
import { manifestText, withoutManagedFields } from '../lib/manifest.ts';
import type { Resource } from '../lib/resource-tree.ts';
import { CodeEditor } from '../parts/code.tsx';
import { Button } from '../parts/controls.tsx';
import { Notice } from '../parts/feedback.tsx';
import { patchResource } from '../resource-api.tsx';

function readObject(text: string): JsonObject {
  const value = parseYaml(text);
  if (!isObject(value)) throw new ArgoError('INVALID_ARGUMENT', 'This is not an object');
  return value;
}

export function ManifestEditor({
  application,
  resource,
  live,
  onClose,
}: {
  application: Application;
  resource: Resource;
  live: JsonObject;
  onClose: () => void;
}) {
  // The object may change while somebody edits it. What is sent are the changes to the version that was opened.
  const [original] = useState(() => withoutManagedFields(live));
  const [text, setText] = useState(() => manifestText(original));
  const [problem, setProblem] = useState<string>();
  const { isRunning, error, run } = useAction();
  const save = async (): Promise<void> => {
    const patch = createMergePatch(original, readObject(text));
    if (Object.keys(patch).length > 0) {
      await patchResource(application, resource, patch);
      notify(`Changed ${resource.kind} ${resource.name}`);
    }
    onClose();
  };
  const check = (next: string): void => {
    setText(next);
    try {
      readObject(next);
      setProblem(undefined);
    } catch (failure) {
      setProblem(errorMessage(failure));
    }
  };
  return (
    <div class="stack editor-page">
      {resource.status && (
        <Notice severity="warning">
          This resource comes from the source of the application. The next sync brings back what the source
          says.
        </Notice>
      )}
      {error !== undefined && (
        <Notice severity="error" title="The object was not changed">
          <span class="long-text">{errorMessage(error)}</span>
        </Notice>
      )}
      <CodeEditor label="Live manifest" value={text} error={problem} onChange={check} />
      <div class="inline">
        <Button
          look="primary"
          isBusy={isRunning}
          aria-disabled={problem !== undefined || undefined}
          onClick={() => problem === undefined && run(save)}
        >
          Save
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}

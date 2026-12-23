/** Choices that only this browser remembers. */
import { notify, preferences, setPreferences } from '../../browser.tsx';
import { useStore, useTitle } from '../../hooks.tsx';
import { DEFAULT_PREFERENCES, type Theme } from '../../lib/preferences.ts';
import { Button, Choice } from '../../parts/controls.tsx';
import { CheckField, FieldGroup } from '../../parts/form.tsx';
import { SectionHeader } from './parts.tsx';

const CHECKS = [
  ['isNavigationNarrow', 'Narrow navigation', undefined],
  ['hasManagedFields', 'Show managed fields', 'In manifests and comparisons'],
  ['areLogsWrapped', 'Wrap long lines of logs', undefined],
  ['hasLogTimes', 'Show the times of log lines', undefined],
] as const;

export function AppearanceSection() {
  useTitle('Appearance');
  const current = useStore(preferences);
  return (
    <>
      <SectionHeader title="Appearance" />
      <section class="card stack" aria-label="Choices for this browser">
        <FieldGroup title="Theme">
          <Choice<Theme>
            label="Theme"
            value={current.theme}
            options={[
              { value: 'system', label: 'Like the system', icon: 'system' },
              { value: 'light', label: 'Light', icon: 'sun' },
              { value: 'dark', label: 'Dark', icon: 'moon' },
            ]}
            onChange={(theme) => setPreferences({ theme })}
          />
        </FieldGroup>
        <FieldGroup title="Views">
          {CHECKS.map(([key, label, hint]) => (
            <CheckField
              key={key}
              label={label}
              hint={hint}
              checked={current[key]}
              onChange={(value) => setPreferences({ [key]: value })}
            />
          ))}
        </FieldGroup>
        <p>
          <Button
            onClick={() => {
              // What a person has marked is no matter of looks.
              setPreferences({ ...DEFAULT_PREFERENCES, favorites: current.favorites });
              notify('Your choices are back to the defaults');
            }}
          >
            Back to the defaults
          </Button>
        </p>
      </section>
    </>
  );
}

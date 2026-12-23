/** Shows sync, health and phases. Every status has a shape and a word of its own, not only a colour. */
import type { ComponentChildren } from 'preact';
import type { HealthStatusCode, OperationPhase, SyncStatusCode } from '../../api/types.ts';
import type { OperationSummary, Severity } from '../lib/application.ts';

/** The meaning of a status, which decides its colour. */
export type Tone = 'good' | 'moving' | 'attention' | 'bad' | 'paused' | 'neutral';

type Shape = 'check' | 'ring' | 'cross' | 'pause' | 'dashed' | 'question' | 'drift' | 'dot' | 'exclamation';

interface Look {
  readonly tone: Tone;
  readonly shape: Shape;
}

const HEALTH: Readonly<Record<HealthStatusCode, Look>> = {
  Healthy: { tone: 'good', shape: 'check' },
  Progressing: { tone: 'moving', shape: 'ring' },
  Degraded: { tone: 'bad', shape: 'cross' },
  Suspended: { tone: 'paused', shape: 'pause' },
  Missing: { tone: 'attention', shape: 'dashed' },
  Unknown: { tone: 'neutral', shape: 'question' },
};
const SYNC: Readonly<Record<SyncStatusCode, Look>> = {
  Synced: { tone: 'good', shape: 'check' },
  OutOfSync: { tone: 'attention', shape: 'drift' },
  Unknown: { tone: 'neutral', shape: 'question' },
};
const OPERATIONS: Readonly<Record<OperationSummary, Look>> = {
  None: { tone: 'neutral', shape: 'dot' },
  Syncing: { tone: 'moving', shape: 'ring' },
  Terminating: { tone: 'attention', shape: 'ring' },
  Deleting: { tone: 'attention', shape: 'ring' },
  Succeeded: { tone: 'good', shape: 'check' },
  Failed: { tone: 'bad', shape: 'cross' },
  Error: { tone: 'bad', shape: 'exclamation' },
};
const PHASES: Readonly<Record<OperationPhase, Look>> = {
  Running: OPERATIONS.Syncing,
  Terminating: OPERATIONS.Terminating,
  Failed: OPERATIONS.Failed,
  Error: OPERATIONS.Error,
  Succeeded: OPERATIONS.Succeeded,
};
const SEVERITIES: Readonly<Record<Severity, Look>> = {
  error: { tone: 'bad', shape: 'cross' },
  warning: { tone: 'attention', shape: 'exclamation' },
  info: { tone: 'neutral', shape: 'dot' },
};
const UNKNOWN: Look = { tone: 'neutral', shape: 'question' };

const MARKS: Readonly<Record<Shape, string>> = {
  check: 'M4.8 8.2 7 10.4l4.2-4.8',
  ring: '',
  cross: 'M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8',
  pause: 'M6.3 5.5v5M9.7 5.5v5',
  dashed: '',
  question: 'M6.3 6.3a1.7 1.7 0 1 1 2.5 1.5c-.6.3-.8.6-.8 1.2M8 11v.05',
  drift: 'M4.8 6.7h6.4M4.8 9.3h6.4M9.3 4.8 6.7 11.2',
  dot: '',
  exclamation: 'M8 4.8v3.7M8 11v.05',
};

/** The sign of a status without its word. The word has to be next to it or in the label of what contains it. */
export function StatusMark({ look, size = 16 }: { look: Look; size?: number }) {
  const { shape, tone } = look;
  const isFilled = shape !== 'ring' && shape !== 'dashed';
  return (
    <svg
      class={`status-mark tone-${tone} shape-${shape}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      {isFilled ? (
        <circle class="status-disc" cx="8" cy="8" r="7" />
      ) : (
        <circle
          class="status-ring"
          cx="8"
          cy="8"
          r="6"
          pathLength={12}
          stroke-dasharray={shape === 'ring' ? '8 4' : '1.5 1.5'}
        />
      )}
      <path class="status-glyph" d={MARKS[shape]} />
    </svg>
  );
}

/** A status with its word. */
function Status({
  look,
  children,
  title,
}: {
  look: Look;
  children: ComponentChildren;
  title?: string | undefined;
}) {
  return (
    <span class={`status tone-${look.tone}`} title={title}>
      <StatusMark look={look} />
      <span class="status-word">{children}</span>
    </span>
  );
}

const healthLook = (status: string | undefined): Look =>
  status !== undefined && Object.hasOwn(HEALTH, status) ? HEALTH[status as HealthStatusCode] : UNKNOWN;
const syncLook = (status: string | undefined): Look =>
  status !== undefined && Object.hasOwn(SYNC, status) ? SYNC[status as SyncStatusCode] : UNKNOWN;

export const HealthMark = ({ status, size }: { status: string | undefined; size?: number }) => (
  <StatusMark look={healthLook(status)} {...(size ? { size } : {})} />
);
export const SyncMark = ({ status, size }: { status: string | undefined; size?: number }) => (
  <StatusMark look={syncLook(status)} {...(size ? { size } : {})} />
);

export const HealthBadge = ({
  status,
  title,
}: {
  status: string | undefined;
  title?: string | undefined;
}) => (
  <Status look={healthLook(status)} title={title}>
    {status || 'Unknown'}
  </Status>
);

export const SyncBadge = ({ status, title }: { status: string | undefined; title?: string | undefined }) => (
  <Status look={syncLook(status)} title={title}>
    {status || 'Unknown'}
  </Status>
);

const OPERATION_WORDS: Readonly<Partial<Record<OperationSummary, string>>> = {
  None: 'Never synced',
  Succeeded: 'Sync succeeded',
  Failed: 'Sync failed',
  Error: 'Sync error',
};

export const OperationBadge = ({ summary }: { summary: OperationSummary }) => (
  <Status look={OPERATIONS[summary]}>{OPERATION_WORDS[summary] ?? summary}</Status>
);

export const PhaseBadge = ({ phase }: { phase: OperationPhase }) => (
  <Status look={PHASES[phase]}>{phase}</Status>
);

export const SeverityMark = ({ severity }: { severity: Severity }) => (
  <StatusMark look={SEVERITIES[severity]} />
);

/** Says that something has worked. */
export const DoneMark = () => <StatusMark look={{ tone: 'good', shape: 'check' }} />;

/** A status with a word that is not one of Argo CD's. */
export const ToneBadge = ({
  tone,
  children,
  title,
}: {
  tone: Tone;
  children: ComponentChildren;
  title?: string | undefined;
}) => (
  <Status
    look={{
      tone,
      shape: (
        {
          good: 'check',
          moving: 'ring',
          attention: 'exclamation',
          bad: 'cross',
          paused: 'pause',
          neutral: 'dot',
        } as const
      )[tone],
    }}
    title={title}
  >
    {children}
  </Status>
);

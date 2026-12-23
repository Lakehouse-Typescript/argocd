/** Distributes the Applications of an ApplicationSet over the steps of its rollout. */
import type {
  Application,
  ApplicationMatchExpression,
  ApplicationSet,
  ApplicationSetRolloutStep,
} from '../../api/types.ts';
import { labelOf } from '../../kube/types.ts';
import type { Logger } from '../../log.ts';
import { rolloutSteps } from '../application-set.ts';
import type { NewCondition } from '../conditions.ts';

/** What is wrong with a rollout. Steps count from 0. */
export interface RolloutIssues {
  readonly operators: { step: number; operator: string }[];
  /** Steps of Applications that belong to more than one. */
  readonly duplicates: Map<string, number[]>;
  readonly maxUpdates: Map<number, string>;
  readonly emptySteps: number[];
}

/** The steps of a rollout. */
export interface RolloutPlan {
  /** Names of the Applications of each step. */
  readonly steps: readonly (readonly string[])[];
  /** The step of each Application, counted from 0. Applications that no step selects are missing. */
  readonly stepOf: ReadonlyMap<string, number>;
  readonly issues: RolloutIssues;
}

/** Finds the step of every Application by the labels. */
export function planRollout(
  appSet: ApplicationSet,
  applications: readonly Application[],
  logger: Logger,
): RolloutPlan {
  const wanted = rolloutSteps(appSet.spec);
  const steps = wanted.map((): string[] => []);
  const stepOf = new Map<string, number>();
  const issues: RolloutIssues = {
    operators: [],
    duplicates: new Map(),
    maxUpdates: new Map(),
    emptySteps: [],
  };
  for (const application of applications) {
    const { name = '' } = application.metadata;
    for (const [index, step] of wanted.entries()) {
      if (!isSelected(application, step, index, issues)) continue;
      steps[index]?.push(name);
      const first = stepOf.get(name);
      if (first === undefined) {
        stepOf.set(name, index);
        continue;
      }
      logger.warn(
        `AppSet '${appSet.metadata.name ?? ''}' has a invalid matchExpression that selects Application '${name}' label twice, in steps ${first + 1} and ${index + 1}`,
      );
      issues.duplicates.set(name, [...(issues.duplicates.get(name) ?? [first]), index]);
    }
  }
  for (const [index, names] of steps.entries()) if (names.length === 0) issues.emptySteps.push(index);
  return { steps, stepOf, issues };
}

function isSelected(
  application: Application,
  { matchExpressions = [] }: ApplicationSetRolloutStep,
  step: number,
  { operators }: RolloutIssues,
): boolean {
  return matchExpressions.every((expression) => {
    const { key = '', operator = '' } = expression;
    const value = labelOf(application, key);
    // Only `In` needs the label; the original does not even look at other operators without it.
    if (value === undefined) return operator !== 'In';
    if (operator === 'In' || operator === 'NotIn') return matches(value, expression);
    if (!operators.some((known) => known.step === step && known.operator === operator))
      operators.push({ step, operator });
    return false;
  });
}

const matches = (value: string, { operator, values }: ApplicationMatchExpression): boolean =>
  (values ?? []).includes(value) === (operator === 'In');

/** The step of an Application as the status shows it: from 1, or -1 when no step selects it. */
export const stepLabel = ({ stepOf }: RolloutPlan, name: string): string => {
  const step = stepOf.get(name);
  return step === undefined ? '-1' : String(step + 1);
};

/** Tells whether the steps make sense. Only the most important problem is reported. */
export function describeIssues(issues: RolloutIssues): NewCondition {
  const message =
    describeOperators(issues) ??
    describeDuplicates(issues) ??
    describeMaxUpdates(issues) ??
    describeEmptySteps(issues);
  return message === undefined
    ? {
        type: 'InvalidRolloutConfig',
        status: 'False',
        reason: 'ApplicationSetValidRolloutConfig',
        message: 'Rolling Sync Configured correctly',
      }
    : {
        type: 'InvalidRolloutConfig',
        status: 'True',
        reason: 'ApplicationSetInvalidRolloutConfig',
        message,
      };
}

function describeOperators({ operators }: RolloutIssues): string | undefined {
  if (operators.length === 0) return undefined;
  const steps = operators.map(({ step }) => step + 1).join(', ');
  const names = operators.map(({ operator }) => operator).join(', ');
  const start = operators.length === 1 ? `Step ${steps} has` : `Steps ${steps} have`;
  return `${start} invalid matchExpression operators: ${names}. Supported Operators are 'In' and 'NotIn'`;
}

function describeDuplicates({ duplicates }: RolloutIssues): string | undefined {
  if (duplicates.size === 0) return undefined;
  const names = [...duplicates.keys()].sort();
  const steps = names.map((name) => (duplicates.get(name) ?? []).map((step) => step + 1).join('-'));
  return names.length === 1
    ? `Application '${names.join('')}' is selected by multiple steps: (${steps.join('')})`
    : `Applications '${names.join("', '")}' are selected by multiple steps: [(${steps.join('), (')})]`;
}

function describeMaxUpdates({ maxUpdates }: RolloutIssues): string | undefined {
  if (maxUpdates.size === 0) return undefined;
  const steps = [...maxUpdates.keys()].map((step) => step + 1).join(', ');
  const values = [...maxUpdates.values()].join(', ');
  return maxUpdates.size === 1
    ? `Step ${steps} has an invalid maxUpdate value: ${values}`
    : `Steps ${steps} have invalid maxUpdate values: [${values}]`;
}

const describeEmptySteps = ({ emptySteps }: RolloutIssues): string | undefined =>
  emptySteps.length === 0
    ? undefined
    : `Steps [${emptySteps.map((step) => step + 1).join(' ')}] have no applications matching their criteria`;

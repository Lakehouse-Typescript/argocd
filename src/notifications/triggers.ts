/** Triggers: conditions that decide when a notification is sent. */
import { createHash } from 'node:crypto';
import { ArgoError, errorMessage } from '../errors.ts';
import { compileExpr, type ExprProgram } from '../expr/index.ts';
import type { Logger } from '../log.ts';
import type { Condition } from './config.ts';
import type { Variables } from './variables.ts';

/** What came out of one condition of a trigger. */
export interface ConditionResult {
  /** Identifies the condition: its position and a hash of its text. */
  key: string;
  isTriggered: boolean;
  /** One notification is sent for each different text; empty for one whenever the condition becomes true. */
  oncePer: string;
  /** Templates to send. */
  templates: readonly string[];
}

interface CompiledCondition {
  key: string;
  when: ExprProgram;
  oncePer: ExprProgram | undefined;
  templates: readonly string[];
}

/** The compiled triggers of one configuration. */
export class Triggers {
  readonly #triggers: ReadonlyMap<string, readonly CompiledCondition[]>;
  readonly #logger: Logger;

  /** Throws EXPRESSION_INVALID when a condition is not valid. */
  constructor(triggers: ReadonlyMap<string, readonly Condition[]>, logger: Logger) {
    this.#logger = logger;
    this.#triggers = new Map([...triggers].map(([name, conditions]) => [name, conditions.map(compile)]));
  }

  /**
   * Evaluates all conditions of a trigger. One that fails counts as false. Rejects when there is no such trigger.
   */
  async run(name: string, variables: Variables): Promise<ConditionResult[]> {
    const conditions = this.#triggers.get(name);
    if (!conditions) throw new ArgoError('NOT_FOUND', `trigger '${name}' is not configured`);
    const results: ConditionResult[] = [];
    for (const { key, when, oncePer, templates } of conditions) {
      const env = variables.forCondition();
      const isTriggered =
        (await this.#attempt('when', () => variables.evaluate(() => when.evaluate(env)))) === true;
      const text =
        isTriggered && oncePer
          ? await this.#attempt('oncePer', () => variables.evaluate(() => oncePer.evaluateToString(env)))
          : undefined;
      results.push({ key, isTriggered, oncePer: text ?? '', templates });
    }
    return results;
  }

  async #attempt<T>(kind: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      this.#logger.error(`failed to execute ${kind} condition: ${errorMessage(error)}`);
      return undefined;
    }
  }
}

function compile({ when = '', oncePer, send = [] }: Condition, index: number): CompiledCondition {
  return {
    key: `[${index}].${createHash('sha1').update(when).digest('base64url')}`,
    when: compileExpr(when || 'false'),
    oncePer: oncePer ? compileExpr(oncePer) : undefined,
    templates: send,
  };
}

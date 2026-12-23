/** Fast decisions for the many requests that ask for the same action on different objects. */
import { type Logger, silentLogger } from '../log.ts';
import { type Matcher, type MatchMode, type Policy, policyMatcher, RoleGraph } from './policy.ts';

/** Subjects, resources and actions come from requests, so the number of remembered combinations is limited. */
const MAX_CACHED_RULES = 5_000;

type Rule = {
  resource: Matcher;
  action: Matcher;
  object: Matcher;
  effect: string;
  /** The project of the objects when the line is for a single one. */
  project: string | undefined;
};

/** The permissions of several policy texts, of which the lines are compiled only once. */
export class PolicySet {
  readonly #layers: CompiledPolicy[];
  readonly #graph: RoleGraph;
  /** The rules that apply to a subject, resource and action. */
  readonly #selections = new Map<string, Selection>();

  constructor(layers: CompiledPolicy[]) {
    this.#layers = layers;
    this.#graph = new RoleGraph(layers.map((layer) => layer.grants));
  }

  /** True when `name` is the user or group of a `g` line. */
  isMember(name: string): boolean {
    return this.#layers.some((layer) => layer.members.has(name));
  }

  /** True when a line allows the request and none denies it. */
  allows(subject: string, resource: string, action: string, object: string): boolean {
    // The lengths keep two requests from sharing a key, whatever characters the names have.
    const key = `${subject.length}:${resource.length}:${subject}${resource}${action}`;
    let selection = this.#selections.get(key);
    if (selection === undefined) {
      if (this.#selections.size >= MAX_CACHED_RULES) this.#selections.clear();
      selection = this.#select(subject, resource, action);
      this.#selections.set(key, selection);
    }
    return selection.allows(object);
  }

  #select(subject: string, resource: string, action: string): Selection {
    const selection = new Selection();
    for (const role of this.#graph.rolesOf(subject)) {
      for (const layer of this.#layers) {
        for (const rule of layer.rulesOf(role)) selection.addIfMatching(rule, resource, action);
      }
    }
    return selection;
  }
}

/** One policy text, ready to be used in several sets. */
export class CompiledPolicy {
  readonly grants: Policy['grants'];
  /** The users and groups that have a role. */
  readonly members: ReadonlySet<string>;
  readonly #rules = new Map<string, Rule[]>();

  constructor(policy: Policy, mode: MatchMode, logger: Logger = silentLogger) {
    this.grants = policy.grants;
    this.members = new Set(policy.grants.map((grant) => grant.member));
    const matchers = new Map<string, Matcher>();
    const matcher = (pattern: string): Matcher => {
      const known = matchers.get(pattern) ?? policyMatcher(pattern, mode, logger);
      matchers.set(pattern, known);
      return known;
    };
    for (const permission of policy.permissions) {
      const rules = this.#rules.get(permission.subject) ?? [];
      this.#rules.set(permission.subject, rules);
      rules.push({
        resource: matcher(permission.resource),
        action: matcher(permission.action),
        object: matcher(permission.object),
        effect: permission.effect,
        project: mode === 'glob' ? literalProject(permission.object) : undefined,
      });
    }
  }

  /** The lines of exactly this subject. */
  rulesOf(subject: string): readonly Rule[] {
    return this.#rules.get(subject) ?? [];
  }
}

/** The part before the first slash when it has no wildcards: an object that matches must start with it. */
const literalProject = (object: string): string | undefined => /^([^*?[\]{}\\/]*)\//.exec(object)?.[1];

const firstPart = (object: string): string | undefined => {
  const slash = object.indexOf('/');
  return slash < 0 ? undefined : object.slice(0, slash);
};

/** The rules for one subject, resource and action. Those for one project are found by the name of the project. */
class Selection {
  readonly #general: Rule[] = [];
  readonly #byProject = new Map<string, Rule[]>();
  /** Set when a pattern could not be evaluated: then every request is refused. */
  #isBroken = false;

  addIfMatching(rule: Rule, resource: string, action: string): void {
    try {
      if (!rule.resource(resource) || !rule.action(action)) return;
    } catch {
      this.#isBroken = true;
      return;
    }
    if (rule.project === undefined) {
      this.#general.push(rule);
      return;
    }
    const rules = this.#byProject.get(rule.project);
    if (rules === undefined) this.#byProject.set(rule.project, [rule]);
    else rules.push(rule);
  }

  allows(object: string): boolean {
    if (this.#isBroken) return false;
    const project = firstPart(object);
    const specific = project === undefined ? undefined : this.#byProject.get(project);
    try {
      const general = effectOf(this.#general, object);
      if (general === 'deny') return false;
      const effect = specific === undefined ? undefined : effectOf(specific, object);
      return effect !== 'deny' && (general === 'allow' || effect === 'allow');
    } catch {
      return false;
    }
  }
}

/** The effect of the rules on an object. Every rule is looked at, as a later one may deny what a former allows. */
function effectOf(rules: readonly Rule[], object: string): 'allow' | 'deny' | undefined {
  let effect: 'allow' | undefined;
  for (const rule of rules) {
    if (!rule.object(object)) continue;
    if (rule.effect === 'deny') return 'deny';
    if (rule.effect === 'allow') effect = 'allow';
  }
  return effect;
}

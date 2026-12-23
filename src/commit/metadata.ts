/** What a hydrated commit says about the dry commit it comes from: in its message, in `hydrator.metadata` and notes. */
import type { CommitMetadata, RevisionMetadata, RevisionReference } from '../api/types.ts';
import { timestamp } from '../duration.ts';
import { wrapError } from '../errors.ts';
import { withoutPassword } from '../git/public-url.ts';
import { parseCommitReferences } from '../git/references.ts';
import {
  GoMap,
  GoNil,
  GoSlice,
  GoStruct,
  parseTemplate,
  stringSlice,
  type Template,
  type Value,
} from '../gotemplate/index.ts';
import { withoutEmpty } from '../json/index.ts';
import type { Logger } from '../log.ts';

/** The content of `hydrator.metadata`. */
export interface HydrationMetadata {
  repoURL?: string;
  /** The commit with the unrendered manifests. */
  drySha?: string;
  /** Commands that render the manifests. */
  commands?: string[];
  author?: string;
  date?: string;
  /** The first paragraph of the dry commit's message. */
  subject?: string;
  /** The rest of the message without the `Argocd-reference-commit-*` trailers. */
  body?: string;
  references?: RevisionReference[];
}

/** Describes a dry commit. A password in the URL is left out. */
export function hydrationMetadata(
  repoURL: string,
  drySha: string,
  commit: RevisionMetadata | undefined,
  logger: Logger,
): HydrationMetadata {
  const message = commit?.message ?? '';
  const [subject = ''] = message.split('\n\n', 1);
  const { body } = parseCommitReferences(message.slice(subject.length + 2), logger);
  return withoutEmpty<HydrationMetadata>({
    repoURL: withoutPassword(repoURL),
    drySha,
    author: commit?.author,
    date: commit?.date ? timestamp(new Date(commit.date)) : '',
    subject,
    body,
    references: commit?.references?.map(orderedReference),
  });
}

/** A reference with its fields in the order of the original. */
function orderedReference({ commit }: RevisionReference): RevisionReference {
  if (!commit) return {};
  const { author, date, subject, body, sha, repoUrl } = commit;
  return { commit: withoutEmpty<CommitMetadata>({ author, date, subject, body, sha, repoUrl }) };
}

/** The metadata with its fields in the order of the original. */
function ordered(metadata: HydrationMetadata): HydrationMetadata {
  const { repoURL, drySha, commands, author, date, subject, body, references } = metadata;
  return withoutEmpty({ repoURL, drySha, commands, author, date, subject, body, references });
}

/** The text of a `hydrator.metadata` file. */
export const metadataText = (metadata: HydrationMetadata): string =>
  `${escapeLineSeparators(JSON.stringify(ordered(metadata), null, 2))}\n`;

/** Go escapes these characters, which are line breaks in old JavaScript. */
const escapeLineSeparators = (json: string): string =>
  json.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

/** The message of a hydrated commit. An empty template gives an empty message. */
export function renderCommitMessage(template: string, metadata: HydrationMetadata): string {
  if (template === '') return '';
  let parsed: Template;
  try {
    parsed = parseTemplate('commit-template', template);
  } catch (error) {
    throw wrapError(`failed to parse template ${template}`, error);
  }
  try {
    return parsed.execute({ metadata });
  } catch (error) {
    throw wrapError(`failed to execute go template ${template}`, error);
  }
}

/** Parses the template for `README.md`, which sees the metadata as a Go struct. Call the result to render it. */
export function parseReadme(template: string): (metadata: HydrationMetadata) => string {
  let readme: Template;
  try {
    readme = parseTemplate('readme', template);
  } catch (error) {
    throw wrapError('failed to parse readme template', error);
  }
  return (metadata) => {
    try {
      return readme.execute(goMetadata(metadata));
    } catch (error) {
      throw wrapError('failed to execute readme template', error);
    }
  };
}

/** A struct that `toJson` in a template encodes with the names of the JSON tags, without empty fields. */
class TaggedStruct extends GoStruct {
  readonly #json: object;

  /** `fields` are the name, type and value of each field. */
  constructor(type: string, json: object, fields: readonly (readonly [string, string, Value])[]) {
    super(
      type,
      fields.map(([name, fieldType, value]) => ({ name, type: fieldType, value })),
    );
    this.#json = json;
  }

  override toJson(): Value {
    return new OrderedMap(this.#json);
  }
}

/** Prints like the messages that are generated from protobuf definitions. */
class CommitStruct extends TaggedStruct {
  override goString(): string {
    return `&CommitMetadata{${this.fields()
      .map(({ name, value }) => `${name}:${value},`)
      .join('')}}`;
  }
}

/** Is encoded in the order of its entries, as the fields of a struct are. */
class OrderedMap extends GoMap {
  readonly #keys: string[];

  constructor(object: object) {
    super('interface {}', Object.entries(object));
    this.#keys = Object.keys(object);
  }

  override keys(): string[] {
    return this.#keys;
  }
}

function goMetadata(metadata: HydrationMetadata): GoStruct {
  const references = metadata.references?.map(goReference);
  return new TaggedStruct(
    'hydrator.HydratorCommitMetadata',
    { ...ordered(metadata), ...(references ? { references } : {}) },
    [
      ...textFields({ RepoURL: metadata.repoURL, DrySHA: metadata.drySha }),
      [
        'Commands',
        '[]string',
        metadata.commands ? stringSlice(metadata.commands) : new GoSlice('string', null),
      ],
      ...textFields({ Author: metadata.author, Date: metadata.date }),
      ...textFields({ Subject: metadata.subject, Body: metadata.body }),
      ['References', `[]${REFERENCE}`, new GoSlice(REFERENCE, references ?? null)],
    ],
  );
}

const REFERENCE = 'v1alpha1.RevisionReference';
const COMMIT = '*v1alpha1.CommitMetadata';

function goReference({ commit }: RevisionReference): GoStruct {
  if (!commit) return new TaggedStruct(REFERENCE, {}, [['Commit', COMMIT, new GoNil(COMMIT)]]);
  const { author, date, subject, body, sha, repoUrl } = commit;
  const fields = { Author: author, Date: date, Subject: subject, Body: body, SHA: sha, RepoURL: repoUrl };
  const struct = new CommitStruct(COMMIT, commit, textFields(fields));
  return new TaggedStruct(REFERENCE, { commit: struct }, [['Commit', COMMIT, struct]]);
}

const textFields = (texts: Record<string, string | undefined>): [string, string, Value][] =>
  Object.entries(texts).map(([name, text]) => [name, 'string', text ?? '']);

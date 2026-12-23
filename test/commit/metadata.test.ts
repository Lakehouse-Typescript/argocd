import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommitMetadata, RevisionMetadata } from '../../src/api/types.ts';
import {
  hydrationMetadata,
  metadataText,
  parseReadme,
  renderCommitMessage,
} from '../../src/commit/metadata.ts';
import { withoutEmpty } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { COMMIT_MESSAGE_TEMPLATE, README_TEMPLATE } from '../../src/settings/hydrator-templates.ts';
import { Random, SEED } from '../support/conformance.ts';
import { answerOf, askOriginal } from './support.ts';

interface MetadataCase {
  repoURL: string;
  drySha: string;
  commit: Partial<RevisionMetadata> | null;
  commands: string[];
  message: string;
  readme: string;
}

const REPO_URL = 'https://example.com/guestbook.git';
const SHA = '3ff41cc5247197a6caf50216c4c76cc29d78a97d';
const AUTHOR = 'Test Author <test@example.com>';

const MESSAGES = [
  '',
  'one line',
  'one line\n',
  'two\nlines',
  'subject\n\nbody',
  'subject\n\nbody <b>&amp;</b>\u2028\u2029\n\nmore\n',
  'subject\n\nSigned-off-by: Test <test@example.com>\nArgocd-reference-commit-author: Test <test@example.com>\n',
  'subject\n\nArgocd-reference-commit-sha: abcdef0\nArgocd-reference-commit-sha: not-hex\nArgocd-other: x\r\n',
  'subject\n\nArgocd-reference-commit-subject: feat: x\nArgocd-reference-commit-body: "a\\nb"\nlast',
  '\n\nbody only',
  'emoji 😀 \t"quotes" \\ \x07\x1b\n\n\ufffd',
];
const COMMIT_TEMPLATES = [
  COMMIT_MESSAGE_TEMPLATE,
  '',
  '{{ .metadata }}',
  '{{ .metadata.nothing }}',
  '{{ .metadata.references }}|{{ len .metadata }}',
  '{{ toJson .metadata }}',
  '{{ .metadata.subject | upper',
  '{{ .metadata.subject.x }}',
  '{{ env "HOME" }}',
  '{{ expandenv "$HOME" }}',
  '{{ getHostByName "example.com" }}',
  '{{ index .metadata.references 0 }}',
  '{{ range $k, $v := .metadata }}{{ $k }}={{ $v }};{{ end }}',
];
const README_TEMPLATES = [
  README_TEMPLATE,
  '',
  '{{ . }}',
  '{{ printf "%v|%+v|%T" . . . }}',
  '{{ .Nothing }}',
  '{{ toJson . }}',
  '{{ toPrettyJson .References }}',
  '{{ range .References }}{{ .Commit }}{{ with .Commit }}{{ .SHA }}{{ .Body }}{{ .Date }}{{ end }}{{ end }}',
  '{{ .RepoURL ',
  '{{ .Author }} {{ .Date }} {{ .Subject | quote }} {{ .Body | quote }} {{ len .Commands }}',
  '{{ (index .References 0).Commit.Subject }}',
  '{{ env "HOME" }}',
  '{{ eq .DrySHA "" }}{{ empty .Commands }}{{ empty .References }}{{ .Commands | join "," }}',
];

function randomReference(random: Random): CommitMetadata {
  const maybe = (text: string): string => (random.chance(0.7) ? text : '');
  return withoutEmpty<CommitMetadata>({
    // Not in the order of the original, to see that the order is restored.
    repoUrl: maybe('https://example.com/source.git'),
    sha: maybe(random.pick(['abcdef0123456789', 'xyz', 'abc'])),
    body: maybe('some\nbody'),
    subject: maybe('feat: <new> & shiny'),
    date: maybe('2025-01-02T03:04:05Z'),
    author: maybe(AUTHOR),
  });
}

function randomCase(random: Random): MetadataCase {
  const references = Array.from({ length: random.int(3) }, () => ({ commit: randomReference(random) }));
  const date = random.pick([null, '2025-06-01T12:34:56Z', '2025-06-01T12:34:56+02:00']);
  const author = random.pick([undefined, AUTHOR]);
  const message = random.pick(MESSAGES);
  return {
    repoURL: random.pick([REPO_URL, '']),
    drySha: random.pick([SHA, 'abc', '']),
    commit: random.chance(0.1) ? null : withoutEmpty({ author, date, message, references }),
    commands: random.pick([[], ['helm template . <x>'], ['kustomize build .', 'cd "a b"']]),
    message: random.pick(COMMIT_TEMPLATES),
    readme: random.pick(README_TEMPLATES),
  };
}

async function describe(input: MetadataCase): Promise<Record<string, unknown>> {
  const { repoURL, drySha, commit, commands } = input;
  const metadata = hydrationMetadata(
    repoURL,
    drySha,
    commit ? { date: null, ...commit } : undefined,
    silentLogger,
  );
  if (commands.length > 0) metadata.commands = commands;
  const result: Record<string, unknown> = {};
  const put = async (name: string, work: () => string): Promise<void> => {
    const answer = await answerOf(work);
    result[answer.error === undefined ? name : `${name}Error`] = answer.error ?? answer.result;
  };
  await put('file', () => metadataText(metadata));
  await put('readme', () => parseReadme(input.readme)(metadata));
  await put('message', () => renderCommitMessage(input.message, metadata));
  return result;
}

test('describes dry commits like the original', async () => {
  const random = new Random(SEED);
  const base: MetadataCase = {
    repoURL: REPO_URL,
    drySha: SHA,
    commit: { author: AUTHOR, date: '2025-06-01T12:34:56Z', message: MESSAGES[4] ?? '' },
    commands: ['helm template .'],
    message: COMMIT_MESSAGE_TEMPLATE,
    readme: README_TEMPLATE,
  };
  const cases = [
    base,
    ...MESSAGES.map((message) => ({ ...base, commit: { author: AUTHOR, date: null, message } })),
    { ...base, commit: { date: null, references: [{}] } },
    ...COMMIT_TEMPLATES.map((message) => ({ ...base, message })),
    ...README_TEMPLATES.map((readme) => ({ ...base, readme })),
    ...Array.from({ length: 400 }, () => randomCase(random)),
  ];
  const answers = askOriginal('commit/metadata', 'metadata', cases);
  for (const [index, input] of cases.entries()) {
    assert.deepEqual({ result: await describe(input) }, answers[index], JSON.stringify(input));
  }
});

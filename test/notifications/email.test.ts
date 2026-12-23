/** Mails: the conversation with the SMTP server and the message, compared with the original. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import { silentLogger } from '../../src/log.ts';
import { email } from '../../src/notifications/services/email.ts';
import type { Notification } from '../../src/notifications/services/notification.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { SmtpServer, type SmtpServerOptions } from './smtp-server.ts';
import { ORACLE } from './support.ts';

interface Case {
  name: string;
  options?: object;
  notification?: Notification;
  recipient?: string;
  extensions?: string[];
  replies?: Record<string, string>;
}

const LOGIN = { username: 'user', password: 'pass' };
const mail = (subject: string, body: string): Notification => ({ email: { subject, body } });
const LONG = 'word '.repeat(40);

const CASES: Case[] = [
  { name: 'message', notification: { message: 'hello' } },
  { name: 'nothing', notification: {} },
  {
    name: 'subject and body',
    notification: { message: 'm', ...mail('Subject', 'line 1\nline 2\r\nline 3') },
  },
  { name: 'HTML', options: { html: true }, notification: mail('s', '<b>a = b</b>') },
  { name: 'dots', notification: mail('s', '.\n..\na\n.b\n\n.') },
  { name: 'other languages', notification: mail('Grüße ✓ 日本語', 'Grüße ✓ 日本語') },
  { name: 'long subject', notification: mail(`${LONG}ü ${LONG}`, 'b') },
  { name: 'long plain subject', notification: mail(LONG, 'b') },
  { name: 'long line', notification: mail('s', `${LONG}ü\t \n ${'x'.repeat(200)}\t`) },
  { name: 'subject with line breaks', notification: mail('a\r\nBcc: x@example.com', 'b') },
  { name: 'several recipients', recipient: ' a@example.com  , b@example.com,c@example.com ' },
  { name: 'the same recipient', recipient: 'a@example.com,a@example.com' },
  { name: 'recipient with a name', recipient: 'Person <a@example.com>' },
  { name: 'recipient with a quoted name', recipient: '"A. Person" <a@example.com>' },
  { name: 'recipient in another language', recipient: 'Jürgen <a@example.com>' },
  { name: 'address in another language', recipient: 'jürgen@example.com' },
  { name: 'invalid recipient', recipient: 'nonsense' },
  { name: 'empty recipient', recipient: '' },
  { name: 'line break in the recipient', recipient: 'a@example.com\r\nRCPT TO:<b@example.com>' },
  { name: 'sender with a name', options: { from: 'Argo CD <argocd@example.com>' } },
  { name: 'invalid sender', options: { from: 'x' } },
  { name: 'login', options: LOGIN, extensions: ['SIZE 100', 'AUTH PLAIN LOGIN', '8BITMIME'] },
  { name: 'login in two steps', options: LOGIN, extensions: ['AUTH LOGIN'] },
  { name: 'login with a challenge', options: LOGIN, extensions: ['AUTH PLAIN CRAM-MD5'] },
  { name: 'login that the server does not know', options: LOGIN, extensions: [] },
  {
    name: 'login that fails',
    options: LOGIN,
    extensions: ['AUTH PLAIN'],
    replies: { AUTH: '535 5.7.8 bad credentials' },
  },
  { name: 'login without a password', options: { username: 'user' }, extensions: ['AUTH PLAIN'] },
  { name: 'extensions', extensions: ['8BITMIME', 'SMTPUTF8'], recipient: 'a@example.com' },
  { name: 'old server', replies: { EHLO: '502 unknown command' } },
  { name: 'server that refuses the greeting', replies: { EHLO: '502 unknown', HELO: '501 no' } },
  { name: 'sender refused', replies: { MAIL: '550 no such sender' } },
  { name: 'recipient refused', replies: { RCPT: '550-no\r\n550 such recipient' } },
  { name: 'recipient forwarded', replies: { RCPT: '251 will forward' } },
  { name: 'data refused', replies: { DATA: '554 no' } },
  { name: 'nonsense', replies: { MAIL: 'nonsense' } },
];

function randomCase(random: Random, index: number): Case {
  const parts = ['a', ' ', '=', '\t', 'ü', '✓', '\n', '.', 'word ', '?', '_', '"', '😀', 'long'.repeat(20)];
  const some = (): string => Array.from({ length: random.int(60) }, () => random.pick(parts)).join('');
  return { name: `random mail ${index}`, notification: mail(some().replaceAll('\n', ''), some()) };
}

const optionsOf = ({ options }: Case): string =>
  JSON.stringify({ host: '127.0.0.1', port: '@PORT@', from: 'argocd@example.com', ...options }).replace(
    '"@PORT@"',
    '@PORT@',
  );

/** The date is that of the test, and the order of the headers is random in the original. */
function normalize(transcript: string): string {
  const [, before = '', headers = '', rest = ''] =
    /^(.*?DATA\r\n)(.*?\r\n)(\r\n.*)$/s.exec(transcript.replace(/^Date: .*$/m, 'Date: x')) ?? [];
  if (before === '') return transcript;
  // A line that starts with a space belongs to the one before.
  return (
    before +
    headers
      .split(/\r\n(?! )/)
      .sort()
      .join('\r\n') +
    rest
  );
}

async function send(
  { notification = {}, recipient = 'a@example.com' }: Pick<Case, 'notification' | 'recipient'>,
  options: string,
  server: SmtpServerOptions,
): Promise<{ transcripts: string[]; error?: string }> {
  const smtp = new SmtpServer(server);
  const settings = options.replace('@PORT@', String(await smtp.start()));
  const context = { logger: silentLogger, http: { logger: silentLogger, env: {} }, now: Date.now };
  try {
    const destination = { service: 'email', recipient };
    await email(settings, context).send(notification, destination, AbortSignal.timeout(5000));
    return { transcripts: smtp.transcripts };
  } catch (error) {
    return { transcripts: smtp.transcripts, error: errorMessage(error) };
  } finally {
    await smtp.close();
  }
}

describe('mails', () => {
  const random = new Random(SEED);
  const cases = [...CASES, ...Array.from({ length: 60 }, (_, index) => randomCase(random, index))];
  const expected = originalAnswers(
    'notifications/email',
    cases.map((mailCase) => ({
      op: 'email',
      p: {
        options: optionsOf(mailCase),
        notification: mailCase.notification ?? {},
        recipient: mailCase.recipient ?? 'a@example.com',
        extensions: mailCase.extensions ?? [],
        replies: mailCase.replies ?? {},
      },
    })),
    ORACLE,
  );
  for (const [index, mailCase] of cases.entries()) {
    it(mailCase.name, async () => {
      const { extensions = [], replies = {} } = mailCase;
      const { transcripts, error } = await send(mailCase, optionsOf(mailCase), { extensions, replies });
      const { result, error: originalError } = expected[index] ?? {};
      const { transcript } = result as { transcript: string };
      // The original only looks at the addresses when it is connected.
      if (!error?.includes('invalid address'))
        assert.equal(normalize(transcripts[0] ?? ''), normalize(transcript));
      assert.equal(error, originalError);
    });
  }
});

describe('mails with TLS', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smtp-'));
  let tls = { cert: '', key: '' };
  before(() => {
    const [cert, key] = ['cert.pem', 'key.pem'].map((name) => join(directory, name));
    const subject = ['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'];
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '2',
        '-keyout',
        key ?? '',
        '-out',
        cert ?? '',
        ...subject,
      ],
      { stdio: 'ignore' },
    );
    tls = { cert: readFileSync(cert ?? '', 'utf8'), key: readFileSync(key ?? '', 'utf8') };
  });
  after(() => rmSync(directory, { recursive: true }));

  const options = (more: object): string =>
    optionsOf({ name: '', options: { host: 'localhost', ...LOGIN, insecure_skip_verify: true, ...more } });

  it('starts TLS when the server offers it, and greets it again', async () => {
    const extensions = ['STARTTLS', 'AUTH PLAIN'];
    const { transcripts, error } = await send({}, options({}), { extensions, tls });
    assert.equal(error, undefined);
    const start =
      'EHLO localhost\r\nSTARTTLS\r\n(TLS)\nEHLO localhost\r\nAUTH PLAIN AHVzZXIAcGFzcw==\r\nMAIL FROM';
    assert.ok(transcripts[0]?.startsWith(start), transcripts[0]);
  });

  it('refuses a certificate that is not trusted', async () => {
    const { transcripts, error } = await send({}, options({ insecure_skip_verify: false }), {
      extensions: ['STARTTLS'],
      tls,
    });
    assert.match(error ?? '', /self-signed certificate/);
    assert.ok(!transcripts[0]?.includes('MAIL'));
  });

  // Only Linux has more than one address for the own host.
  it('does not send a password without TLS to another host', {
    skip: process.platform !== 'linux',
  }, async () => {
    const { transcripts, error } = await send({}, options({ host: '127.0.0.2' }), {
      extensions: ['AUTH PLAIN'],
    });
    assert.equal(error, 'unencrypted connection');
    assert.deepEqual(transcripts, ['EHLO localhost\r\nQUIT\r\n']);
  });
});

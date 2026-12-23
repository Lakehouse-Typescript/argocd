/** Questions, the editor, and the end of a command by a signal. */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { Prompter } from '../../src/cli/prompt.ts';
import { runCli } from '../../src/cli/run.ts';
import { testIo } from './support/compare.ts';
import { type Answers, OpenStream, ScriptedServer } from './support/scripted-server.ts';
import { answers } from './support/world.ts';

const home = mkdtempSync(join(tmpdir(), 'argocd-prompt-'));
after(() => rmSync(home, { recursive: true, force: true }));

describe('questions', () => {
  it('keeps the input after an answer for the next question', async () => {
    const io = testIo({ input: '\n  admin \nsecret\nmaybe\nYES\nrest' });
    const prompt = new Prompter(io);
    assert.equal(await prompt.text('Username'), 'admin');
    assert.equal(await prompt.password(), 'secret');
    assert.equal(await prompt.confirm('Sure (y/n)? '), true);
    await assert.rejects(prompt.line('More: '), /^ArgoError: EOF$/);
    assert.equal(io.stdout.text, 'Username: Username: Password: Sure (y/n)? Sure (y/n)? More: ');
  });

  it('reads answers that come in pieces', async () => {
    const stdin = Readable.from([Buffer.from('sec'), Buffer.from('ret\nne'), Buffer.from('xt\n')]);
    const prompt = new Prompter(testIo({ stdin }));
    assert.equal(await prompt.password(), 'secret');
    assert.equal(await prompt.line(''), 'next');
  });

  it('ends with the signal', async () => {
    const controller = new AbortController();
    const prompt = new Prompter(testIo({ stdin: new PassThrough(), signal: controller.signal }));
    const answer = prompt.line('Name: ');
    controller.abort();
    await assert.rejects(answer, /context canceled/);
  });
});

async function withServer<T>(
  more: Answers,
  use: (args: string[], server: ScriptedServer) => Promise<T>,
): Promise<T> {
  const server = await ScriptedServer.start({ ...answers, ...more });
  try {
    return await use(['--server', server.address, '--plaintext', '--auth-token', 'x'], server);
  } finally {
    await server.close();
  }
}

describe('the editor', () => {
  /** An editor that changes the file, and notes what it was given. */
  const editor = join(home, 'editor');
  writeFileSync(
    editor,
    `#!/bin/sh\necho "$1" >> ${home}/paths\nls -ld "$(dirname "$1")" "$1" >> ${home}/modes\n${'eval "$EDIT"'}\n`,
  );
  chmodSync(editor, 0o700);
  const temporary = join(home, 'tmp');
  mkdirSync(temporary);

  async function edit(
    script: string,
    more: Answers = {},
  ): Promise<{ status: number; stderr: string; calls: number }> {
    const saved = process.env['TMPDIR'];
    process.env['TMPDIR'] = temporary;
    try {
      return await withServer({ 'ProjectService/Update': {}, ...more }, async (flags, server) => {
        const env = {
          HOME: home,
          PATH: '/usr/bin:/bin',
          EDITOR: editor,
          EDIT: script,
        };
        const io = testIo({ env, cwd: home });
        const status = await runCli(['proj', 'edit', 'default', ...flags], io);
        const calls = server.calls.filter(([name]) => name === 'ProjectService/Update').length;
        return { status, stderr: io.stderr.text, calls };
      });
    } finally {
      if (saved === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = saved;
    }
  }

  it('removes its file after a change', async () => {
    const { status, calls } = await edit(`echo 'description: edited' > "$1"`);
    assert.deepEqual([status, calls], [0, 1]);
    assert.deepEqual(readdirSync(temporary), []);
    const [directory = '', file = ''] = readFileSync(join(home, 'modes'), 'utf8').split('\n');
    assert.match(directory, /^drwx------/);
    assert.match(file, /^-rw-------/);
  });

  it('opens it again after a refused change', async () => {
    let attempts = 0;
    const { status, calls } = await edit(`echo "description: '$(wc -l < ${home}/paths)'" > "$1"`, {
      'ProjectService/Update': () => {
        attempts++;
        if (attempts === 1) throw new Error('validation error, retry required');
        return {};
      },
    });
    assert.deepEqual([status, calls], [0, 2]);
    assert.deepEqual(readdirSync(temporary), []);
  });

  it('removes it when nothing was changed', async () => {
    const { status, stderr, calls } = await edit('true');
    assert.deepEqual([status, calls], [20, 0]);
    assert.match(stderr, /edit cancelled, no valid changes were saved/);
    assert.deepEqual(readdirSync(temporary), []);
  });

  it('removes it when the editor fails', async () => {
    const { status, stderr } = await edit('exit 3');
    assert.equal(status, 20);
    assert.match(stderr, /exit status 3/);
    assert.deepEqual(readdirSync(temporary), []);
  });
});

describe('a signal', () => {
  it('ends a command that waits for the server', async () => {
    const waiting = { 'ApplicationService/Watch': new OpenStream([]) };
    await withServer(waiting, async (flags, server) => {
      const controller = new AbortController();
      const io = testIo({ env: { HOME: home }, signal: controller.signal });
      const running = runCli(['app', 'wait', 'guestbook', '--sync', ...flags], io);
      while (!server.calls.some(([name]) => name === 'ApplicationService/Watch'))
        await new Promise((resolve) => setTimeout(resolve, 5));
      controller.abort(new Error('signal interrupt'));
      assert.notEqual(await running, 0);
      assert.match(io.stderr.text, /got signal interrupt, attempting graceful shutdown/);
    });
  });
});

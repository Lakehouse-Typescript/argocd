import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { paletteColor, parseAnsi, stripAnsi } from '../../src/ui/lib/ansi.ts';
import {
  addEntries,
  findLines,
  logQuery,
  MAX_LINES,
  markHits,
  NO_LINES,
  severityOfLine,
} from '../../src/ui/lib/log-lines.ts';
import { keySequence, TerminalScreen } from '../../src/ui/lib/terminal-screen.ts';

describe('the colours of logs', () => {
  it('splits a line by its styles', () => {
    const parts = parseAnsi('\x1b[1;31merror\x1b[0m: disk \x1b[38;5;208mfull\x1b[m');
    assert.deepEqual(
      parts.map(({ text, style }) => [text, style.color, style.isBold ?? false]),
      [
        ['error', 1, true],
        [': disk ', undefined, false],
        ['full', 208, false],
      ],
    );
  });
  it('drops everything that is no text', () => {
    assert.equal(stripAnsi('\x1b]0;title\x07a\x1b[2Kb\x1b[?25lc\rd\x00e\tf'), 'abcde\tf');
  });
  it('knows the palette', () => {
    assert.equal(paletteColor(16), '#000000');
    assert.equal(paletteColor(231), '#ffffff');
    assert.equal(paletteColor(196), '#ff0000');
    assert.equal(paletteColor(244), '#808080');
  });
});

const entry = (content: string, last = false) => ({
  content,
  podName: 'web-1',
  timeStamp: '2026-03-01T08:00:00Z',
  timeStampStr: '2026-03-01T08:00:00Z',
  last,
});

describe('the lines of a log', () => {
  it('counts on after old lines were dropped', () => {
    let lines = addEntries(
      NO_LINES,
      Array.from({ length: MAX_LINES }, (_, index) => entry(`l${index}`)),
    );
    lines = addEntries(lines, [entry('new'), entry('', true)]);
    assert.equal(lines.lines.length, MAX_LINES);
    assert.equal(lines.dropped, 1);
    assert.equal(lines.lines.at(-1)?.number, MAX_LINES + 1);
    assert.equal(lines.lines[0]?.number, 2);
  });
  it('finds text through colours', () => {
    const content = 'an \x1b[31mer\x1b[0mror and an Error';
    const hits = markHits(content, 'error').filter(({ isHit }) => isHit);
    assert.deepEqual(
      hits.map(({ text }) => text),
      ['er', 'ror', 'Error'],
    );
    assert.equal(
      markHits(content, 'error')
        .map(({ text }) => text)
        .join(''),
      stripAnsi(content),
    );
    assert.deepEqual(findLines(addEntries(NO_LINES, [entry('ok'), entry(content)]), 'ERROR'), [1]);
  });
  it('guesses how serious a line is', () => {
    assert.equal(severityOfLine('level=error msg=x'), 'error');
    assert.equal(severityOfLine('\x1b[33mWARN\x1b[0m slow'), 'warning');
    assert.equal(severityOfLine('terrors of the deep'), undefined);
  });
  it('asks only for what is wanted', () => {
    const request = {
      container: 'web',
      tailLines: 100,
      sinceSeconds: 0,
      filter: '',
      isCaseSensitive: false,
      isPrevious: true,
    };
    assert.deepEqual(logQuery(request, false), {
      container: 'web',
      follow: 'false',
      tailLines: '100',
      sinceSeconds: '0',
      filter: undefined,
      matchCase: undefined,
      previous: 'true',
    });
  });
});

describe('TerminalScreen', () => {
  const textOf = (screen: TerminalScreen): string[] =>
    screen.lines.map((parts) =>
      parts
        .map(({ text }) => text)
        .join('')
        .trimEnd(),
    );
  const show = (text: string, rows = 4, columns = 10): string[] => {
    const screen = new TerminalScreen(rows, columns);
    screen.write(text);
    return textOf(screen);
  };

  it('writes, wraps and scrolls', () => {
    assert.deepEqual(show('one\r\ntwo'), ['one', 'two', '', '']);
    assert.deepEqual(show('0123456789abc'), ['0123456789', 'abc', '', '']);
    // What scrolls away stays in the history.
    assert.deepEqual(show('1\r\n2\r\n3\r\n4\r\n5'), ['1', '2', '3', '4', '5']);
  });
  it('moves the cursor and erases', () => {
    assert.deepEqual(show('abc\x1b[2Dx'), ['axc', '', '', '']);
    assert.deepEqual(show('abc\b\b\x1b[K'), ['a', '', '', '']);
    assert.deepEqual(show('one\r\ntwo\x1b[H\x1b[2J!'), ['!', '', '', '']);
    assert.deepEqual(show('\x1b[3;4Hx'), ['', '', '   x', '']);
  });
  it('puts sequences together that arrive in pieces', () => {
    const screen = new TerminalScreen(2, 10);
    for (const letter of 'a\x1b[31mb\x1b[1;1Hc') screen.write(letter);
    assert.deepEqual(textOf(screen), ['cb', '']);
  });
  it('gives the screen of the shell back after a program', () => {
    const screen = new TerminalScreen(3, 10);
    screen.write('$ top\x1b[?1049h\x1b[Hfull');
    assert.deepEqual(textOf(screen), ['full', '', '']);
    screen.write('\x1b[?1049l');
    assert.deepEqual(textOf(screen), ['$ top', '', '']);
  });
  it('answers where the cursor is', () => {
    const answers: string[] = [];
    new TerminalScreen(4, 10, (text) => answers.push(text)).write('ab\x1b[6n');
    assert.deepEqual(answers, ['\x1b[1;3R']);
  });
  it('keeps the text when its size changes', () => {
    const screen = new TerminalScreen(4, 10);
    screen.write('one\r\ntwo');
    screen.resize(3, 5);
    assert.deepEqual(textOf(screen).slice(0, 2), ['one', 'two']);
  });
  it('survives hostile output', () => {
    const screen = new TerminalScreen(5, 10);
    screen.write('\x1b[999999999;999999999H\x1b[999999999L\x1b[999999999P\x1b[999999999@x\x1b[99999999S');
    let seed = Number(process.env.SEED ?? 5);
    for (let round = 0; round < 20_000; round++) {
      seed = (seed * 48271) % 2147483647;
      screen.write(
        ['\x1b', '[', '3', ';', 'H', 'J', 'm', 'a', '\r\n', 'L', 'M', '?', 'h', '7', '漢', '1049'][
          seed % 16
        ] ?? '',
      );
      if (seed % 500 === 0) screen.resize((seed % 7) + 1, (seed % 13) + 1);
    }
    assert.ok(screen.cursor.row >= 0);
  });
});

describe('keySequence', () => {
  const press = (key: string, changes = {}, hasApplicationKeys = false): string | undefined =>
    keySequence(
      { key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...changes },
      hasApplicationKeys,
    );
  it('sends what terminals send', () => {
    assert.equal(press('a'), 'a');
    assert.equal(press('Enter'), '\r');
    assert.equal(press('ArrowUp'), '\x1b[A');
    assert.equal(press('ArrowUp', {}, true), '\x1bOA');
    assert.equal(press('ArrowLeft', { ctrlKey: true }), '\x1b[1;5D');
    assert.equal(press('c', { ctrlKey: true }), '\x03');
    assert.equal(press('b', { altKey: true }), '\x1bb');
  });
  it('leaves the shortcuts of the browser alone', () => {
    assert.equal(press('c', { metaKey: true }), undefined);
    assert.equal(press('C', { ctrlKey: true, shiftKey: true }), undefined);
    assert.equal(press('Shift'), undefined);
  });
});

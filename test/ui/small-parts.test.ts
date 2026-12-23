import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hasLogs, shortKind } from '../../src/ui/lib/kinds.ts';
import {
  externalLinks,
  isHash,
  repositoryPage,
  revisionPage,
  safeUrl,
  shortRevision,
} from '../../src/ui/lib/links.ts';
import { DEFAULT_PREFERENCES, parsePreferences } from '../../src/ui/lib/preferences.ts';
import { Store } from '../../src/ui/lib/store.ts';
import { formatRelative, formatSpan, parseSpan, parseTime } from '../../src/ui/lib/time.ts';

const HASH = '47e2a1b3c4d5e6f708192a3b4c5d6e7f80910213';

describe('links from clusters', () => {
  it('are followed only with http and https', () => {
    assert.equal(safeUrl('https://a.example.com/x'), 'https://a.example.com/x');
    for (const text of [
      'javascript:alert(1)',
      'data:text/html,x',
      ' JaVaScRiPt:x',
      '/relative',
      'file:///etc',
      '',
      undefined,
    ])
      assert.equal(safeUrl(text), undefined, String(text));
  });
  it('may have a title', () => {
    assert.deepEqual(
      externalLinks(['https://b.example.com/', 'Shop|https://a.example.com', 'Bad|javascript:x']),
      [
        { title: 'Shop', url: 'https://a.example.com/' },
        { title: 'b.example.com', url: 'https://b.example.com/' },
      ],
    );
  });
});

describe('pages of repositories', () => {
  const cases: [repository: string, revision: string, path: string, page: string | undefined][] = [
    ['https://github.com/a/b.git', HASH, '', `https://github.com/a/b/commit/${HASH}`],
    ['git@github.com:a/b.git', 'main', 'apps/x', 'https://github.com/a/b/tree/main/apps/x'],
    ['https://gitlab.com/a/b/c.git', HASH, '', `https://gitlab.com/a/b/c/-/commit/${HASH}`],
    ['https://bitbucket.org/a/b', 'main', '.', 'https://bitbucket.org/a/b/src/main'],
    ['https://git.example.com/a/b.git', HASH, '', undefined],
    ['https://github.com/%zz/b.git', HASH, '', undefined],
    ['not an address', HASH, '', undefined],
  ];
  for (const [repository, revision, path, page] of cases)
    it(`of ${repository}`, () => assert.equal(revisionPage(repository, revision, path), page));
  it('without a revision', () =>
    assert.equal(repositoryPage('git@github.com:a/b.git'), 'https://github.com/a/b'));
});

describe('revisions', () => {
  it('are shortened when they are hashes', () => {
    assert.equal(shortRevision(HASH), '47e2a1b');
    assert.equal(shortRevision(`sha256:${HASH}${HASH.slice(0, 24)}`), 'sha256:47e2a1b');
    assert.equal(shortRevision('release-1.2'), 'release-1.2');
    assert.ok(!isHash('1.2.3'));
  });
});

describe('times', () => {
  const MINUTE = 60_000;
  it('are told with one or two units', () => {
    const cases: [number, string][] = [
      [0, '0 s'],
      [59_999, '59 s'],
      [90 * MINUTE, '1 h 30 m'],
      [24 * 60 * MINUTE, '1 d'],
      [50 * 24 * 60 * MINUTE, '50 d'],
    ];
    for (const [span, text] of cases) assert.equal(formatSpan(span), text);
    assert.equal(formatRelative(0, 120_000), '2 m ago');
    assert.equal(formatRelative(120_000, 0), 'in 2 m');
    assert.equal(formatRelative(0, 1000), 'just now');
    assert.equal(formatRelative(30 * 24 * 60 * MINUTE, 1000), 'in 30 d');
  });
  it('are missing when Go writes its zero', () => {
    for (const text of ['0001-01-01T00:00:00Z', 'x', '', null, undefined])
      assert.equal(parseTime(text), undefined);
    assert.equal(parseTime('1970-01-01T00:01:00Z'), MINUTE);
  });
  it('are read as spans', () => {
    const cases: [string, number | undefined][] = [
      ['12h', 43_200],
      ['1d 6h', 108_000],
      ['90s', 90],
      ['', undefined],
      ['12', undefined],
      ['-1h', undefined],
      ['1h x', undefined],
    ];
    for (const [text, seconds] of cases) assert.equal(parseSpan(text), seconds, text);
  });
});

describe('preferences', () => {
  it('survive broken storage', () => {
    for (const text of [null, '', '{', '[]', '"x"', 'null'])
      assert.deepEqual(parsePreferences(text), DEFAULT_PREFERENCES);
    const stored = JSON.stringify({
      theme: 'neon',
      isNavigationNarrow: 'yes',
      favorites: ['a/b', 7],
      diffLayout: 'split',
    });
    assert.deepEqual(parsePreferences(stored), {
      ...DEFAULT_PREFERENCES,
      favorites: ['a/b'],
      diffLayout: 'split',
    });
  });
  it('survive a round trip', () => {
    const preferences = { ...DEFAULT_PREFERENCES, theme: 'dark', hasLogTimes: true } as const;
    assert.deepEqual(parsePreferences(JSON.stringify(preferences)), preferences);
  });
});

describe('Store', () => {
  it('tells about changes only', () => {
    const store = new Store(1);
    const seen: number[] = [];
    const stop = store.subscribe(() => seen.push(store.value));
    store.set(1);
    store.update((value) => value + 1);
    stop();
    store.set(3);
    assert.deepEqual(seen, [2]);
  });
});

describe('kinds', () => {
  it('have short names', () => {
    assert.equal(shortKind('Deployment'), 'deploy');
    assert.equal(shortKind('ServiceMonitor'), 'sm');
    assert.equal(shortKind('Widget'), 'widget');
    assert.equal(shortKind('constructor'), 'construc');
    assert.ok(hasLogs('Pod') && !hasLogs('Service'));
  });
});

/** Calls the operations of our repo server and of the original with the same requests. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';
import { getString, isObject } from '../../src/json/index.ts';
import { RepoServer, type RepoServerOptions } from '../../src/repo/index.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { originalAnswers } from '../support/conformance.ts';

/** The operations that take one request. */
export type Operation = Exclude<
  {
    [Name in keyof RepoServer]: RepoServer[Name] extends (...args: never[]) => unknown ? Name : never;
  }[keyof RepoServer],
  'close' | 'listPlugins' | 'generateManifestWithFiles' | typeof Symbol.asyncDispose
>;

/** A request to compare. `@fixtures@` stands for the test's directory and `@server@` for the package server. */
export type ServiceCall = [operation: Operation, request: object];

/** Starts our repo server. It is closed after the tests. */
export async function startRepoServer(options: RepoServerOptions = {}): Promise<RepoServer> {
  const server = await RepoServer.start({ pluginSocketDirectory: '/nonexistent', ...options });
  after(() => server.close());
  return server;
}

/** Where the sources of a comparison are. */
export interface Places {
  /** The test's directory. */
  root: string;
  /** Address of the package server. */
  host?: string;
  /** False when commits contain the address of the server, so that their ids are different in every run. */
  areCommitsStable?: boolean;
}

/** Compares the answers of our server with those of the original, one call after the other. */
export async function compareAnswers(
  name: string,
  calls: readonly ServiceCall[],
  places: Places,
  options: RepoServerOptions = {},
): Promise<void> {
  const { root, host = '127.0.0.1:1', areCommitsStable = true } = places;
  process.env['ORACLE_FIXTURES'] = root;
  process.env['ORACLE_SERVER'] = host;
  const answers = originalAnswers(
    `repo/${name}`,
    calls.map(([operation, p]) => ({ op: `service.${operation}`, p })),
    '/opt/oracle/bin/oracle-repo',
  );
  // The original has some files outside of its cache. Digests change with the version of the compression library.
  const comparable = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(plain(value))
        .replaceAll(root, '@fixtures@')
        .replaceAll(host, '@server@')
        .replace(/\/tmp\/[0-9a-f-]{36}/g, '<path to cached source>')
        .replace(/\/tmp\/helm\w+/g, '/tmp/helm')
        .replace(/sha256:[0-9a-f]{64}/g, 'sha256:...')
        .replace(/\b[0-9a-f]{40}\b/g, (commit) => (areCommitsStable ? commit : '<commit>')),
    );
  const server = await RepoServer.start({ pluginSocketDirectory: '/nonexistent', ...options });
  try {
    for (const [index, [operation, request]] of calls.entries()) {
      const expected = answers[index];
      const text = JSON.stringify(request).replaceAll('@fixtures@', root).replaceAll('@server@', host);
      const actual = await answerOf(server, operation, JSON.parse(text));
      const label = `${operation} ${JSON.stringify(request)}`;
      const original = expected?.error ? { error: expected.error } : expected;
      assert.deepEqual(comparable(actual), comparable(original), label);
    }
  } finally {
    await server.close();
  }
}

async function answerOf(server: RepoServer, operation: Operation, request: unknown): Promise<unknown> {
  try {
    return { result: await server[operation](request as never) };
  } catch (error) {
    return { error: causeText(error) };
  }
}

/**
 * Leaves out what is empty, as the wire format does, and writes bytes as Go does. Items with a name are sorted,
 * because the original has them in random order.
 */
function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) {
    const nameOf = (item: unknown): string => getString(item, 'name');
    return value.map(plain).sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0));
  }
  if (!isObject(value)) return value;
  const isEmpty = (item: unknown): boolean =>
    item === undefined || item === null || item === '' || item === false || isEmptyObject(item);
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, item]) => [key, plain(item)] as const)
      .filter(([, item]) => !isEmpty(item)),
  );
}

const isEmptyObject = (item: unknown): boolean =>
  typeof item === 'object' && Object.keys(item ?? {}).length === 0;

/** Starts the server for charts and images in its own process, and returns its address. */
export async function startPackageServer(root: string): Promise<string> {
  const child = spawn(process.execPath, [join(import.meta.dirname, 'package-server.ts'), root], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  after(() => child.kill());
  for await (const chunk of child.stdout) return String(chunk).trim();
  throw new Error('the package server did not start');
}

/** The requests that the package server got so far. */
export const requestsOf = (root: string): string[] =>
  readFileSync(join(root, 'requests.log'), 'utf8').split('\n').filter(Boolean);

/** What to put into the registry of the package server. */
export interface TestImage {
  layers: { content: Buffer; mediaType: string }[];
  configType?: string;
  config?: string;
  annotations?: Record<string, string>;
}

/** Puts an image into the registry of the package server and returns its digest. */
export function pushImage(root: string, name: string, tag: string, image: TestImage): string {
  const directory = join(root, 'registry', name);
  for (const kind of ['manifests', 'blobs']) mkdirSync(join(directory, kind), { recursive: true });
  const digestOf = (content: Buffer): string =>
    `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const blob = (content: Buffer, mediaType: string): object => {
    const digest = digestOf(content);
    writeFileSync(join(directory, 'blobs', digest), content);
    return { mediaType, digest, size: content.length };
  };
  const { configType = 'application/vnd.oci.empty.v1+json', config = '{}', annotations } = image;
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: blob(Buffer.from(config), configType),
      layers: image.layers.map(({ content, mediaType }) => blob(content, mediaType)),
      ...(annotations ? { annotations } : {}),
    }),
  );
  const digest = digestOf(manifest);
  for (const reference of [tag, digest]) writeFileSync(join(directory, 'manifests', reference), manifest);
  return digest;
}

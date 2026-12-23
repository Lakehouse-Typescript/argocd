/** Sources for the tests, and the answers of the original for them. */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { temporaryDirectory } from '../git/support.ts';
import { originalAnswers } from '../support/conformance.ts';

const TESTDATA = join(import.meta.dirname, '..', 'fixtures', 'repo', 'testdata');

/** A temporary copy of the original's test data. Generating manifests may change files, so each test needs its own. */
export class Workspace {
  readonly root = temporaryDirectory();

  constructor(...directories: ('reposerver' | 'helm' | 'kustomize' | 'files' | 'plugin')[]) {
    for (const name of directories) {
      cpSync(join(TESTDATA, name), join(this.root, name), { recursive: true, verbatimSymlinks: true });
    }
  }

  /** The absolute path of a file in the copy. */
  path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  /** Writes files by path. */
  write(files: Record<string, string>): void {
    for (const [name, content] of Object.entries(files)) {
      const file = this.path(name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }

  /** Asks the original. Parameters and answers name the copy `@fixtures@`, wherever it is. */
  answers(name: string, op: string, parameters: readonly unknown[]): OracleAnswer[] {
    process.env['ORACLE_FIXTURES'] = this.root;
    return originalAnswers(
      `repo/${name}`,
      parameters.map((p) => ({ op, p })),
      '/opt/oracle/bin/oracle-repo',
    );
  }

  /** Replaces the path of the copy by `@fixtures@`. */
  anonymous(text: string): string {
    return text.replaceAll(this.root, '@fixtures@');
  }
}

/** Our YAML parser words syntax errors differently, and counts some of them to the next line. */
export const withoutYamlReason = (message: string): string =>
  message.replace(/(?<=yaml: )line \d+: (?!line )[^\n]*$/, '...');

/** The versions of the tools that the recorded answers were made with; other ones write other manifests. */
const TOOL_VERSIONS = { helm: 'v4.3', kustomize: 'v5.8.3' };

const ORACLE_TOOLS = '/opt/oracle/bin';
if (existsSync(ORACLE_TOOLS)) process.env['PATH'] = `${ORACLE_TOOLS}:${process.env['PATH'] ?? ''}`;

/** A reason to skip a test that needs this tool, or false. */
export function missingTool(name: keyof typeof TOOL_VERSIONS): string | false {
  const args = name === 'helm' ? ['version', '--template', '{{.Version}}'] : ['version'];
  const { stdout } = spawnSync(name, args, { encoding: 'utf8' });
  const version = TOOL_VERSIONS[name];
  return stdout?.trim() === version ? false : `${name} ${version} is not installed`;
}

/** An entry of {@link createTar}. */
export interface TarEntry {
  name: string;
  type?: string;
  target?: string;
  content?: string;
  mode?: string;
  size?: number;
}

/** An archive with exactly these entries. */
export function createTar(...entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { name, type = '0', target = '', content = '', mode = '0000666', size } of entries) {
    const block = Buffer.alloc(512);
    block.write(name, 0);
    block.write(mode, 100);
    block.write((size ?? Buffer.byteLength(content)).toString(8).padStart(11, '0'), 124);
    block.write(' '.repeat(8), 148);
    block.write(type, 156);
    block.write(target, 157);
    block.write('ustar\x0000', 257, 'latin1');
    const checksum = block.reduce((sum, byte) => sum + byte, 0);
    block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(block, Buffer.from(content), Buffer.alloc((512 - (Buffer.byteLength(content) % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

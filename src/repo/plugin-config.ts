/** Configuration of a config management plugin: the file `plugin.yaml` in its sidecar. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Command } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { fileErrorText } from '../files.ts';
import { getPath, isObject, stringifyJson } from '../json/index.ts';
import { fromJson } from '../rpc/json-reader.ts';
import { messageType } from '../rpc/schema.ts';
import { wrapCause } from '../settings/status-error.ts';
import { parseYaml } from '../yaml/index.ts';
import type { ParameterAnnouncement } from './types.ts';

/** How a plugin finds out whether it supports a source. The first field that is set counts. */
export interface PluginDiscovery {
  /** Glob for a file in the application directory. */
  fileName?: string;
  find?: Command & {
    /** Glob that can use `**` for any number of directories. */
    glob?: string;
  };
}

/** What a plugin does. */
export interface PluginSpec {
  version?: string;
  /** Runs before `generate`. */
  init?: Command;
  /** Writes manifests to standard output. */
  generate: Command;
  discover?: PluginDiscovery;
  /** Parameters that users can set: a fixed list, and a command that writes a list as JSON. */
  parameters?: { static?: ParameterAnnouncement[]; dynamic?: Command };
  /** Gives the source files the permissions they have in the repository. */
  preserveFileMode?: boolean;
  /** Gives the commands access to the credentials of the repository. */
  provideGitCreds?: boolean;
}

/** A `ConfigManagementPlugin` file. */
export interface PluginConfig {
  kind: string;
  metadata: { name: string };
  spec: PluginSpec;
}

/** Reads and checks the file `plugin.yaml` in a directory. */
export async function readPluginConfig(directory: string): Promise<PluginConfig> {
  const path = join(directory, 'plugin.yaml');
  const text = await readFile(path, 'utf8').catch((error: unknown) => {
    throw new ArgoError('CONFIG_INVALID', fileErrorText(error), { cause: error });
  });
  return parsePluginConfig(text);
}

/** Reads and checks the text of a `plugin.yaml`. */
export function parsePluginConfig(text: string): PluginConfig {
  const config = parseConfigYaml(text);
  const name = textAt(config, 'metadata', 'name');
  if (!name) throw invalid('metadata.name should be non-empty');
  const kind = textAt(config, 'kind') ?? '';
  if (kind !== KIND) throw invalid(`kind should be ${KIND}, found ${kind}`);
  const generate = commandAt(config, 'spec', 'generate');
  if (!generate.command?.length) throw invalid('spec.generate command should be non-empty');
  const announcements = getPath(config, 'spec', 'parameters', 'static') ?? null;
  return {
    kind,
    metadata: { name },
    spec: {
      version: textAt(config, 'spec', 'version') ?? '',
      init: commandAt(config, 'spec', 'init'),
      generate,
      discover: {
        fileName: textAt(config, 'spec', 'discover', 'fileName') ?? '',
        find: {
          ...commandAt(config, 'spec', 'discover', 'find'),
          glob: textAt(config, 'spec', 'discover', 'find', 'glob') ?? '',
        },
      },
      parameters: {
        static: readAnnouncements(announcements),
        dynamic: commandAt(config, 'spec', 'parameters', 'dynamic'),
      },
      preserveFileMode: flagAt(config, 'spec', 'preserveFileMode'),
      provideGitCreds: flagAt(config, 'spec', 'provideGitCreds'),
    },
  };
}

const KIND = 'ConfigManagementPlugin';

const invalid = (problem: string): ArgoError =>
  new ArgoError('CONFIG_INVALID', `invalid plugin configuration file. ${problem}`);

function parseConfigYaml(text: string): unknown {
  try {
    return parseYaml(text);
  } catch (error) {
    throw wrapCause('invalid plugin configuration file', error);
  }
}

function textAt(config: unknown, ...path: string[]): string | undefined {
  const value = getPath(config, ...path) ?? undefined;
  if (value !== undefined && typeof value !== 'string') throw invalid(`${path.join('.')} should be a string`);
  return value;
}

const flagAt = (config: unknown, ...path: string[]): boolean => {
  const value = getPath(config, ...path) ?? false;
  if (typeof value !== 'boolean') throw invalid(`${path.join('.')} should be a boolean`);
  return value;
};

function commandAt(config: unknown, ...path: string[]): Command {
  const words = (field: string): string[] => {
    const value = getPath(config, ...path, field) ?? [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw invalid(`${path.join('.')}.${field} should be a list of strings`);
    }
    return value;
  };
  return { command: words('command'), args: words('args') };
}

/** Checks a list of parameter announcements that a user or a command wrote. */
export function readAnnouncements(value: unknown): ParameterAnnouncement[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new ArgoError('CONFIG_INVALID', 'a list of parameters was expected');
  const type = messageType('reposerver.ParameterAnnouncement');
  return value.filter(isObject).map((item) => fromJson(type, stringifyJson(item)));
}

/** Whether a plugin can find out itself for which sources it is meant. */
export const isDiscoveryConfigured = (discover: PluginDiscovery | undefined): boolean =>
  !!discover?.fileName || !!discover?.find?.glob || !!discover?.find?.command?.length;

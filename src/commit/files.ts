/** Writes the files of a hydrated commit into a clone. */
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path/posix';
import { withContext } from '../errors.ts';
import { withoutEmpty } from '../json/index.ts';
import { fileError } from '../repo/files.ts';
import { manifestsToYaml } from './manifest-yaml.ts';
import { type HydrationMetadata, metadataText, parseReadme } from './metadata.ts';
import type { RootDirectory } from './root-directory.ts';
import type { CommitHydratedManifestsRequest, HydratedManifestDetails } from './types.ts';

/** Name of the file with the rendered manifests. */
const MANIFESTS = 'manifest.yaml';

/** Makes Git hosts hide the generated files in reviews. */
const GIT_ATTRIBUTES = `**/README.md linguist-generated=true
**/hydrator.metadata linguist-generated=true`;

/** What {@link writeForPaths} works with. */
export interface HydratedFiles {
  root: RootDirectory;
  /** Describes the dry commit, for the file at the top of the repository. */
  metadata: HydrationMetadata;
  paths: NonNullable<CommitHydratedManifestsRequest['paths']>;
  readmeTemplate: string;
  /** Whether Git sees a difference in a file. */
  hasChanged(path: string): Promise<boolean>;
}

/**
 * Writes the manifests of every path, and next to manifests that changed how to render them. Other files stay as they
 * are, as in the original. Returns whether any manifest changed; without a change there is nothing to commit.
 */
export async function writeForPaths(files: HydratedFiles): Promise<boolean> {
  const { root, metadata, paths, readmeTemplate } = files;
  const { repoURL, drySha } = metadata;
  await withContext('failed to write top-level hydrator metadata', writeMetadata(root, '', metadata));
  await withContext('failed to write git attributes', writeGitAttributes(root));
  let hasChanges = false;
  for (const details of paths) {
    const { path: configuredPath = '', manifests = [], commands = [] } = details;
    const path = configuredPath === '.' ? '' : configuredPath;
    if (path !== '') await withContext('failed to create path', root.createDirectory(path));
    await withContext('failed to write manifests', writeManifests(root, path, manifests));
    const hasChanged = files.hasChanged(join(path, MANIFESTS));
    if (!(await withContext('failed to check if anything changed on the manifest', hasChanged))) continue;
    hasChanges = true;
    const hydration = withoutEmpty<HydrationMetadata>({ repoURL, drySha, commands });
    await withContext('failed to write hydrator metadata', writeMetadata(root, path, hydration));
    await withContext('failed to write readme', writeReadme(root, path, hydration, readmeTemplate));
  }
  return hasChanges;
}

function writeMetadata(root: RootDirectory, directory: string, metadata: HydrationMetadata): Promise<void> {
  const file = root.openFile(join(directory, 'hydrator.metadata'));
  return writeText(withContext('failed to create hydrator metadata file', file), () =>
    metadataText(metadata),
  );
}

function writeGitAttributes(root: RootDirectory): Promise<void> {
  const file = root.openFile('.gitattributes');
  return writeText(withContext('failed to create git attributes file', file), () => GIT_ATTRIBUTES);
}

function writeManifests(
  root: RootDirectory,
  directory: string,
  manifests: readonly HydratedManifestDetails[],
): Promise<void> {
  // The original creates executable files, and Git keeps that.
  const file = withContext('failed to open manifest file', root.openFile(join(directory, MANIFESTS), 0o777));
  return writeText(file, () => manifestsToYaml(manifests.map((manifest) => manifest.manifestJSON ?? '')));
}

async function writeReadme(
  root: RootDirectory,
  directory: string,
  metadata: HydrationMetadata,
  template: string,
): Promise<void> {
  const readme = parseReadme(template);
  const file = withContext('failed to create README file', root.openFile(join(directory, 'README.md')));
  await writeText(file, () => readme(metadata));
}

/** The content is made after the file was opened, so that the same error wins as in the original. */
async function writeText(opened: Promise<FileHandle>, content: () => string): Promise<void> {
  const file = await opened;
  try {
    await file.writeFile(content());
  } catch (error) {
    throw fileError(error);
  } finally {
    await file.close();
  }
}

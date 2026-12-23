/** The clusters and repositories of the settings. */
import type { Logger } from '../log.ts';
import { Database } from '../settings/database.ts';
import type { SettingsManager } from '../settings/manager.ts';
import type { AppSetDatabase } from './ports.ts';

/** Looks clusters and repositories up in the settings of Argo CD. */
export function settingsDatabase(settings: SettingsManager, logger: Logger): AppSetDatabase {
  const database = new Database(settings, undefined, logger);
  return {
    getClusterSecrets: () => settings.store.clusterSecrets.list(),
    getCluster: (server) => database.getCluster(server),
    getClusterServersByName: (name) => database.getClusterServersByName(name),
    getRepository: (url, project) => database.getRepository(url, project),
  };
}

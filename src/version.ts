/** Version of this package, and the version of Argo CD that it behaves like. */

import pkg from '../package.json' with { type: 'json' };

export const VERSION = pkg.version;

/** Argo CD version whose behaviour, API and objects this package follows. */
export const ARGO_CD_VERSION = '3.6.7';

/** What servers answer when they are asked for their version. Clients compare the first part with their own. */
export const SERVER_VERSION = `v${ARGO_CD_VERSION}+argocd.${VERSION}`;

/** The platform in the words of Go, such as `linux/amd64`. */
export const PLATFORM = `${process.platform === 'win32' ? 'windows' : process.platform}/${process.arch === 'x64' ? 'amd64' : process.arch}`;

/** The `User-Agent` of a component for requests to Kubernetes and to package registries. */
export const userAgent = (component: string): string => `${component}/v${ARGO_CD_VERSION} (${PLATFORM})`;

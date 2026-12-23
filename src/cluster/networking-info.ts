/** What an object says about the network: the objects it sends traffic to, its addresses and links to open. */
import type { LoadBalancerIngress, ResourceNetworkingInfo, ResourceRef } from '../api/types.ts';
import { isArgoError } from '../errors.ts';
import { getArray, getNumber, getObject, getString, isObject, own, withoutEmpty } from '../json/index.ts';
import { annotationOf, annotationsOf, gvkOf, namespaceOf } from '../kube/types.ts';
import { validateExternalUrl } from '../settings/urls.ts';

/** Annotations with this prefix hold links that the user interface shows for the object. */
const LINK_PREFIX = 'link.argocd.argoproj.io/';
/** Leaves out the links that are derived from host names. */
const IGNORE_DEFAULT_LINKS = 'argocd.argoproj.io/ignore-default-links';

const GATEWAY_GROUP = 'gateway.networking.k8s.io';
const ROUTE_KINDS: readonly string[] = ['HTTPRoute', 'GRPCRoute', 'TCPRoute', 'TLSRoute', 'UDPRoute'];

/** The network information of an object; `undefined` when there is none. */
export function networkingInfoOf(object: object): ResourceNetworkingInfo | undefined {
  const links = linksOf(object);
  const { group, kind } = gvkOf(object);
  switch (group) {
    case '':
      if (kind === 'Service') return serviceInfo(object, links);
      if (kind === 'Pod')
        return infoOf({ labels: stringMap(object, 'metadata', 'labels'), externalURLs: links });
      break;
    case 'extensions':
    case 'networking.k8s.io':
      if (kind === 'Ingress') return ingressInfo(object, links);
      break;
    case 'networking.istio.io':
      if (kind === 'VirtualService') return virtualServiceInfo(object, links);
      if (kind === 'ServiceEntry') return serviceEntryInfo(object) ?? linkInfo(links);
      break;
    case GATEWAY_GROUP:
      if (ROUTE_KINDS.includes(kind)) return routeInfo(object, links);
      if (kind === 'Gateway') return gatewayInfo(object, links);
      break;
  }
  return linkInfo(links);
}

const infoOf = (
  info: {
    [K in keyof ResourceNetworkingInfo]?: ResourceNetworkingInfo[K] | undefined;
  },
): ResourceNetworkingInfo => withoutEmpty<ResourceNetworkingInfo>(info);

const linkInfo = (links: string[]): ResourceNetworkingInfo | undefined =>
  links.length === 0 ? undefined : { externalURLs: links };

/** Links from annotations, as `url` or `title|url`. Only web addresses, because they end up in a page. */
function linksOf(object: object): string[] {
  return Object.entries(annotationsOf(object))
    .filter(([name]) => name.startsWith(LINK_PREFIX))
    .map(([, value]) => value)
    .filter((value) => isExternalUrl(value.slice(value.indexOf('|') + 1)));
}

function isExternalUrl(url: string): boolean {
  try {
    validateExternalUrl(url);
    return true;
  } catch (error) {
    if (isArgoError(error)) return false;
    throw error;
  }
}

/** A map of strings; `undefined` when it is missing or when one value is something else. */
function stringMap(object: object, ...path: string[]): Record<string, string> | undefined {
  const map = getObject(object, ...path);
  if (!map || Object.keys(map).length === 0) return undefined;
  return Object.values(map).every((value) => typeof value === 'string')
    ? (map as Record<string, string>)
    : undefined;
}

/** Collects references, each once. */
class Targets {
  readonly #refs = new Map<string, ResourceRef>();

  add(kind: string, namespace: string, name: string, group = ''): void {
    const ref = withoutEmpty<ResourceRef>({ group, kind, namespace, name });
    this.#refs.set(`${group}/${kind}/${namespace}/${name}`, ref);
  }

  list(): ResourceRef[] {
    return [...this.#refs.values()];
  }
}

function loadBalancerAddresses(object: object): LoadBalancerIngress[] {
  return getArray(object, 'status', 'loadBalancer', 'ingress').flatMap((item): LoadBalancerIngress[] => {
    const hostname = getString(item, 'hostname');
    const ip = getString(item, 'ip');
    if (hostname !== '') return [{ hostname }];
    return ip === '' ? [] : [{ ip }];
  });
}

const addressText = ({ hostname, ip }: LoadBalancerIngress): string => hostname || ip || '';

function serviceInfo(object: object, links: string[]): ResourceNetworkingInfo {
  const isLoadBalancer = getString(object, 'spec', 'type') === 'LoadBalancer';
  return infoOf({
    targetLabels: stringMap(object, 'spec', 'selector'),
    ingress: isLoadBalancer ? loadBalancerAddresses(object) : [],
    externalURLs: links,
  });
}

function ingressInfo(object: object, links: string[]): ResourceNetworkingInfo {
  const ingress = loadBalancerAddresses(object);
  const namespace = namespaceOf(object);
  const { group, version } = gvkOf(object);
  const field = group === 'networking.k8s.io' && version === 'v1' ? ['service', 'name'] : ['serviceName'];
  const targets = new Targets();
  const urls = new Set<string>();
  const addTarget = (backend: unknown): void => {
    const service = getString(backend, ...field);
    if (service !== '') targets.add('Service', namespace, service);
  };

  addTarget(getObject(object, 'spec', 'backend'));
  const usesTls = tlsTest(object);
  for (const rule of getArray(object, 'spec', 'rules')) {
    const host = getString(rule, 'host') || (ingress.map(addressText).find((text) => text !== '') ?? '');
    const scheme = usesTls(host) ? 'https' : 'http';
    for (const path of getArray(rule, 'http', 'paths')) {
      addTarget(getObject(path, 'backend'));
      if (host === '' || !isObject(path)) continue;
      urls.add(`${scheme}://${host}${getString(path, 'path').replace(/\*$/, '')}`);
    }
  }
  return infoOf({
    targetRefs: targets.list(),
    ingress,
    externalURLs: ignoresDefaultLinks(object) ? links : [...links, ...urls],
  });
}

/** Tells for which hosts an Ingress has a certificate. One with a secret counts for all hosts, as in the original. */
function tlsTest(object: object): (host: string) => boolean {
  const entries = getArray(object, 'spec', 'tls');
  if (entries.some((entry) => (own(entry, 'secretName') ?? null) !== null)) return () => true;
  const hosts = new Set(entries.flatMap((entry) => [own(entry, 'host'), ...getArray(entry, 'hosts')]));
  return (host) => hosts.has(host);
}

function ignoresDefaultLinks(object: object): boolean {
  return ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(annotationOf(object, IGNORE_DEFAULT_LINKS) ?? '');
}

function virtualServiceInfo(object: object, links: string[]): ResourceNetworkingInfo {
  const targets = new Targets();
  for (const rule of getArray(object, 'spec', 'http')) {
    for (const route of getArray(rule, 'route')) {
      const host = getObject(route, 'destination')?.host;
      if (typeof host !== 'string') continue;
      const [service = '', namespace = namespaceOf(object)] = host.split('.', 2);
      targets.add('Service', namespace, service);
    }
  }
  return infoOf({ targetRefs: targets.list(), externalURLs: links });
}

function serviceEntryInfo(object: object): ResourceNetworkingInfo | undefined {
  if (!getObject(object, 'spec', 'workloadSelector', 'labels')) return undefined;
  return infoOf({
    targetLabels: stringMap(object, 'spec', 'workloadSelector', 'labels'),
    targetRefs: [{ kind: 'Pod' }],
  });
}

function routeInfo(object: object, links: string[]): ResourceNetworkingInfo {
  const targets = new Targets();
  const add = (reference: unknown, defaultKind: string, defaultGroup: string): void => {
    const name = getString(reference, 'name');
    if (name === '') return;
    const namespace = getString(reference, 'namespace') || namespaceOf(object);
    const group = getString(reference, 'group') || defaultGroup;
    targets.add(getString(reference, 'kind') || defaultKind, namespace, name, group);
  };
  for (const parent of getArray(object, 'spec', 'parentRefs')) add(parent, 'Gateway', GATEWAY_GROUP);
  for (const rule of getArray(object, 'spec', 'rules'))
    for (const backend of getArray(rule, 'backendRefs')) add(backend, 'Service', '');
  return infoOf({ targetRefs: targets.list(), externalURLs: links });
}

function gatewayInfo(object: object, links: string[]): ResourceNetworkingInfo {
  const ingress = gatewayAddresses(object);
  const urls = ignoresDefaultLinks(object) ? [] : gatewayUrls(object, ingress);
  return infoOf({ ingress, externalURLs: [...links, ...urls] });
}

function gatewayAddresses(object: object): LoadBalancerIngress[] {
  return getArray(object, 'status', 'addresses').flatMap((address): LoadBalancerIngress[] => {
    const type = getString(address, 'type');
    const value = getString(address, 'value');
    if (value === '') return [];
    if (type === 'Hostname') return [{ hostname: value }];
    return type === 'IPAddress' || type === '' ? [{ ip: value }] : [];
  });
}

function gatewayUrls(object: object, addresses: readonly LoadBalancerIngress[]): string[] {
  const urls = new Set<string>();
  for (const listener of getArray(object, 'spec', 'listeners')) {
    if (!isObject(listener)) continue;
    const hostname = getString(listener, 'hostname');
    const isSecure = ['HTTPS', 'TLS'].includes(getString(listener, 'protocol'));
    const port = Math.trunc(getNumber(listener, 'port') ?? 0);
    const portText = port === (isSecure ? 443 : 80) ? '' : `:${port}`;
    const hosts = hostname !== '' && hostname !== '*' ? [hostname] : addresses.map(addressText);
    for (const host of hosts) urls.add(`${isSecure ? 'https' : 'http'}://${host}${portText}`);
  }
  return [...urls].filter(isExternalUrl);
}

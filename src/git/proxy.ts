/** Selects the proxy for a request like Go's `httpproxy` package: from a repository secret or the environment. */

import { BlockList, isIP } from 'node:net';
import type { Environment } from '../env.ts';

/** Proxy settings of a repository. */
export interface ProxySettings {
  /** Proxy URL; the environment decides when it is empty. */
  proxy?: string | undefined;
  /** Comma separated hosts, domains and networks that are contacted directly. Only used together with `proxy`. */
  noProxy?: string | undefined;
}

/** The proxy URL to use for a request, or `undefined` for a direct connection. */
export function proxyFor(
  url: URL,
  settings: ProxySettings = {},
  env: Environment = process.env,
): string | undefined {
  const fromEnv = (name: string): string => env[name] || env[name.toLowerCase()] || '';
  const configured = settings.proxy !== undefined && settings.proxy !== '';
  const variable = url.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY';
  const proxy = configured ? settings.proxy : fromEnv(variable);
  const noProxy = configured ? (settings.noProxy ?? '') : fromEnv('NO_PROXY');
  if (!proxy || !isProxied(url, noProxy)) return undefined;
  return proxy.includes('://') ? proxy : `http://${proxy}`;
}

/** The environment for a command that must use the repository's proxy. */
export function withProxyEnv(env: Environment, settings: ProxySettings): Environment {
  if (!settings.proxy) return env;
  const others = Object.entries(env).filter(([name]) => !/^(?:https?_proxy|no_proxy)/i.test(name));
  return {
    ...Object.fromEntries(others),
    http_proxy: settings.proxy,
    https_proxy: settings.proxy,
    no_proxy: settings.noProxy ?? '',
  };
}

function isProxied(url: URL, noProxy: string): boolean {
  const host = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (host === 'localhost' || isLoopback(host)) return false;
  return !noProxy.split(',').some((entry) => matchesNoProxy(entry.trim().toLowerCase(), host, port));
}

function isLoopback(host: string): boolean {
  return (isIP(host) === 4 && host.startsWith('127.')) || host === '::1' || /^::ffff:(?:127\.|7f)/.test(host);
}

function matchesNoProxy(entry: string, host: string, port: string): boolean {
  if (entry === '') return false;
  if (entry === '*') return true;
  if (entry.includes('/')) return isIP(host) !== 0 && isInNetwork(entry, host);
  const [, bracketed, plain, entryPort] = /^(?:\[(.*)\]|([^:]*))(?::([0-9]+))?$/.exec(entry) ?? [];
  const name = bracketed ?? plain ?? entry;
  if (entryPort !== undefined && entryPort !== port) return false;
  if (isIP(name) !== 0) return name === host;
  const domain = name.replace(/^\*/, '');
  if (domain.startsWith('.')) return host.endsWith(domain);
  return host === domain || host.endsWith(`.${domain}`);
}

function isInNetwork(cidr: string, address: string): boolean {
  const [network = '', bits = ''] = cidr.split('/', 2);
  const version = isIP(network);
  if (version === 0 || !/^[0-9]+$/.test(bits) || Number(bits) > (version === 4 ? 32 : 128)) return false;
  const list = new BlockList();
  const family = version === 4 ? 'ipv4' : 'ipv6';
  list.addSubnet(network, Number(bits), family);
  return list.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
}

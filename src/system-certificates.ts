/** The certificate authorities that connections trust when nothing else is configured. */
import { getCACertificates } from 'node:tls';

let certificates: string[] | undefined;

/** Go programs trust the certificates of the operating system, Node.js only its own list. These are both. */
export function systemCertificates(): string[] {
  certificates ??= [...new Set([...getCACertificates('system'), ...getCACertificates('default')])];
  return certificates;
}

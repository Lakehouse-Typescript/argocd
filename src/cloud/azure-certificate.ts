/** Logs an Azure application in with its certificate instead of a secret. */
import { createHash, type KeyObject, randomUUID, X509Certificate } from 'node:crypto';
import { readUserFile } from '../cli/files.ts';
import { ArgoError, withContext } from '../errors.ts';
import { type AzureApp, azureTokenUrl } from './azure.ts';
import { readPrivateKey, signJwt } from './oauth.ts';

const LIFETIME_SECONDS = 600;

/** Signs a token with the key in a PEM file, which must also have the certificate. */
export async function certificateAssertion(app: AzureApp, path: string): Promise<string> {
  const { certificate, key } = await withContext('failed to read certificate', readCertificate(path));
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: azureTokenUrl(app),
    exp: now + LIFETIME_SECONDS,
    iss: app.clientId,
    jti: randomUUID(),
    nbf: now,
    sub: app.clientId,
  };
  const header = {
    alg: 'PS256',
    typ: 'JWT',
    'x5t#S256': createHash('sha256').update(certificate.raw).digest('base64'),
    // Lets an application trust all certificates with its name instead of a fixed one.
    x5c: [certificate.raw.toString('base64')],
  } as const;
  return signJwt(header, claims, key);
}

const invalid = (problem: string): ArgoError => new ArgoError('CONFIG_INVALID', problem);

async function readCertificate(path: string): Promise<{ certificate: X509Certificate; key: KeyObject }> {
  if (path.endsWith('.pfx'))
    throw new ArgoError('UNIMPLEMENTED', 'PKCS#12 files (.pfx) are not supported, only PEM files');
  const pem = await withContext(`failed to read the certificate file (${path})`, readUserFile(path));
  const key = readPrivateKey(pem, 'failed to decode a pem block from private key');
  if (key.asymmetricKeyType !== 'rsa') throw invalid('pkcs8 contained non-RSA key. Expected RSA key');
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g) ?? [];
  const certificate = blocks.map(parseCertificate).find((candidate) => candidate.checkPrivateKey(key));
  if (!certificate) throw invalid('unable to find a matching public certificate');
  return { certificate, key };
}

function parseCertificate(pem: string): X509Certificate {
  try {
    return new X509Certificate(pem);
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', 'unable to parse certificate', { cause: error });
  }
}

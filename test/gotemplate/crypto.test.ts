import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import { ArgoError } from '../../src/errors.ts';
import { renderTemplate } from '../../src/gotemplate/index.ts';

const render = (text: string, data: unknown = {}): string => renderTemplate(text, data);

test('random strings', () => {
  const formats: [name: string, pattern: RegExp][] = [
    ['randAlphaNum', /^[A-Za-z0-9]{40}$/],
    ['randAlpha', /^[A-Za-z]{40}$/],
    ['randNumeric', /^[0-9]{40}$/],
    ['randAscii', /^[ -~]{40}$/],
  ];
  for (const [name, pattern] of formats) {
    const [first, second] = [render(`{{ ${name} 40 }}`), render(`{{ ${name} 40 }}`)];
    assert.match(first, pattern);
    assert.notEqual(first, second);
  }
  assert.equal(Buffer.from(render('{{ randBytes 33 }}'), 'base64').length, 33);
  assert.equal([...render('{{ shuffle "aabbcc" }}')].toSorted().join(''), 'aabbcc');
});

test('randInt stays in its range', () => {
  const seen = new Set(render('{{ range 500 }}{{ randInt -2 3 }} {{ end }}').trim().split(' '));
  assert.deepEqual([...seen].toSorted(), ['-1', '-2', '0', '1', '2']);
});

test('uuidv4', () => {
  assert.match(
    render('{{ uuidv4 }}'),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test('bcrypt and htpasswd', () => {
  assert.ok(bcrypt.compareSync('secret', render('{{ bcrypt "secret" }}')));
  const [user, hash] = render('{{ htpasswd "me" "secret" }}').split(':');
  assert.equal(user, 'me');
  assert.ok(bcrypt.compareSync('secret', hash!));
});

test('AES round trip', () => {
  const data = { text: 'a text of more than one block, é世', key: 'k'.repeat(40) };
  const text =
    '{{ $c := encryptAES .key .text }}{{ $d := encryptAES .key .text }}{{ eq $c $d }} {{ decryptAES .key $c }}';
  assert.equal(render(text, data), `false ${data.text}`);
});

test('private keys', () => {
  const types: [argument: string, header: string, type: string][] = [
    ['rsa', 'RSA PRIVATE KEY', 'rsa'],
    ['ecdsa', 'EC PRIVATE KEY', 'ec'],
    ['ed25519', 'PRIVATE KEY', 'ed25519'],
  ];
  for (const [argument, header, type] of types) {
    const pem = render(`{{ genPrivateKey "${argument}" }}`);
    assert.ok(pem.startsWith(`-----BEGIN ${header}-----\n`));
    assert.equal(createPrivateKey(pem).asymmetricKeyType, type);
  }
  assert.equal(render('{{ genPrivateKey "nope" }}'), 'Unknown type nope');
});

test('a certificate authority and a certificate it signs', () => {
  const text = `{{ $ca := genCA "my-ca" 365 -}}
{{ $cert := genSignedCert "example.com" (list "10.0.0.1" "::1") (list "a.example.com" "*.b.example.com") 30 $ca -}}
{{ dict "ca" $ca.Cert "caKey" $ca.Key "cert" $cert.Cert "key" $cert.Key | toJson }}`;
  const pem = JSON.parse(render(text)) as Record<'ca' | 'caKey' | 'cert' | 'key', string>;
  const [ca, cert] = [new X509Certificate(pem.ca), new X509Certificate(pem.cert)];
  assert.equal(ca.subject, 'CN=my-ca');
  assert.equal(ca.issuer, 'CN=my-ca');
  assert.equal(ca.ca, true);
  assert.ok(ca.verify(ca.publicKey));
  assert.ok(ca.checkPrivateKey(createPrivateKey(pem.caKey)));

  assert.equal(cert.subject, 'CN=example.com');
  assert.equal(cert.ca, false);
  assert.ok(cert.checkIssued(ca));
  assert.ok(cert.verify(ca.publicKey));
  assert.ok(cert.checkPrivateKey(createPrivateKey(pem.key)));
  assert.equal(
    cert.subjectAltName,
    'DNS:a.example.com, DNS:*.b.example.com, IP Address:10.0.0.1, IP Address:0:0:0:0:0:0:0:1',
  );
  assert.equal(cert.checkHost('x.b.example.com'), '*.b.example.com');
  const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86_400_000;
  assert.equal(days, 30);
  assert.ok(Math.abs(Date.parse(cert.validFrom) - Date.now()) < 60_000);
});

test('a certificate for a given key', () => {
  for (const type of ['ecdsa', 'ed25519']) {
    const text = `{{ $k := genPrivateKey "${type}" }}{{ $c := genSelfSignedCertWithKey "host" nil (list "host") 1 $k }}{{ $c.Cert }}|{{ $c.Key }}`;
    const [certificate, key] = render(text).split('|');
    const cert = new X509Certificate(certificate!);
    assert.ok(cert.verify(createPublicKey(createPrivateKey(key!))));
    assert.equal(cert.subjectAltName, 'DNS:host');
  }
});

test('buildCustomCert checks the pair', () => {
  const text = `{{ $a := genSelfSignedCertWithKey "a" nil nil 1 (genPrivateKey "ecdsa") }}{{ $b := genSelfSignedCertWithKey "b" nil nil 1 (genPrivateKey "ecdsa") -}}
{{ $c := buildCustomCert (b64enc $a.Cert) (b64enc $a.Key) }}{{ eq $c.Cert $a.Cert }} {{ genSignedCertWithKey "x" nil nil 1 $c $b.Key | kindOf }}`;
  assert.equal(render(text), 'true struct');
  assert.throws(
    () => render(text.replace('(b64enc $a.Key)', '(b64enc $b.Key)')),
    (error: unknown) => error instanceof ArgoError && error.code === 'TEMPLATE_FAILED',
  );
});

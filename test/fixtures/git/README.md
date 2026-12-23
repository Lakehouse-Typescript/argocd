# Fixtures for `src/git`

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7) to the calls in the tests. The tests write them
when `RECORD=1` is set. This needs the oracle `/opt/oracle/bin/oracle-repo`, a small Go program that links the code of
the original; its source is `/opt/oracle/core/repo/main.go`.

| Files | Contents | Recorded by |
| --- | --- | --- |
| `url`, `revision`, `constraints`, `versions`, `proxy-url` | URLs, revisions, version ranges, proxies | `RECORD=1 node --test test/git/url.test.ts` |
| `certificates`, `hostnames`, `known-hosts`, `host-patterns`, `fingerprints` | Data of the ConfigMaps for certificates and SSH hosts | `RECORD=1 node --test test/git/certs.test.ts` |
| `doublestar`, `doublestar-glob` | Patterns of the "new" file globbing | `RECORD=1 node --test test/git/doublestar.test.ts` |
| `references` | Trailers of commits that name other commits | `RECORD=1 node --test test/git/credentials.test.ts` |

These files are copies from the original:

- `*.asc`: public GnuPG keys from `util/sourceintegrity/testdata`.
- `ssh_known_hosts`: `test/certificates/ssh_known_hosts`.
- `certificates.pem`: the certificates in `util/cert/cert_test.go`.

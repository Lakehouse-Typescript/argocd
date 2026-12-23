# Fixtures of the glob tests

What the original (Argo CD v3.6.7) answers for random patterns and texts, written by
`RECORD=1 node --test test/glob/glob.test.ts`:

- `glob.json.gz`: globs as in projects and policies (`github.com/gobwas/glob`),
- `path.json.gz`: globs as in paths (`filepath.Match`),
- `regex.json.gz`: regular expressions in lists.

`SEED=<number>` compares other random cases. `test/fixtures/settings/README.md` describes the oracle that both need.

# Fixtures of the RBAC tests

What the original (Argo CD v3.6.7) decides, written by `RECORD=1 node --test test/rbac/rbac.test.ts`:

- `builtin.json.gz`: the text of `assets/builtin-policy.csv`,
- `enforce.json.gz`: decisions about random requests with random policies and projects,
- `project-policies.json.gz`: the policies that come from random projects.

`SEED=<number>` compares other random cases. `test/fixtures/settings/README.md` describes the oracle that both need.

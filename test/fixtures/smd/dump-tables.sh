#!/bin/sh
# Writes tables.json.gz: the test tables of sigs.k8s.io/structured-merge-diff (v6.4.2), copied out of its Go tests.
# Usage: dump-tables.sh <directory of a Go module that requires structured-merge-diff>
# The tests run as a package of that module, in a directory that is removed at the end.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$1"
smd=$(go list -mod=mod -m -f '{{.Dir}}' sigs.k8s.io/structured-merge-diff/v6)
work=$(mktemp -d "$PWD/smd-tables-XXXXXX")
trap 'rm -rf "$work"' EXIT

cat > "$work/dump_test.go" <<'GO'
package typed_test

import (
	"encoding/json"
	"os"
	"testing"

	"sigs.k8s.io/structured-merge-diff/v6/fieldpath"
)

type row = map[string]any

var tables = row{}

func set(s *fieldpath.Set) string {
	b, err := s.ToJSON()
	if err != nil {
		panic(err)
	}
	return string(b)
}

func add(table, name, typeName string, schema any, rows []row) {
	list, _ := tables[table].([]row)
	tables[table] = append(list, row{"name": name, "type": typeName, "schema": schema, "rows": rows})
}

func addMerge(name, typeName string, schema any, triplets []mergeTriplet) {
	rows := []row{}
	for _, t := range triplets {
		rows = append(rows, row{"lhs": t.lhs, "rhs": t.rhs, "out": t.out})
	}
	add("merge", name, typeName, schema, rows)
}

func addFields(name, typeName string, schema any, pairs []objSetPair) {
	rows := []row{}
	for _, p := range pairs {
		rows = append(rows, row{"object": p.object, "set": set(p.set)})
	}
	add("fields", name, typeName, schema, rows)
}

func addCompare(name, typeName string, schema any, quints []symdiffQuint) {
	rows := []row{}
	for _, q := range quints {
		rows = append(rows, row{
			"lhs": q.lhs, "rhs": q.rhs,
			"removed": set(q.removed), "modified": set(q.modified), "added": set(q.added),
		})
	}
	add("compare", name, typeName, schema, rows)
}

func TestDump(t *testing.T) {
	for _, c := range mergeCases {
		addMerge(c.name, c.rootTypeName, c.schema, c.triplets)
	}
	for _, c := range fieldsetCases {
		addFields(c.name, c.rootTypeName, c.schema, c.pairs)
	}
	for _, c := range symdiffCases {
		addCompare(c.name, c.rootTypeName, c.schema, c.quints)
	}
	for _, c := range removeCases {
		rows := []row{}
		for _, q := range c.quadruplets {
			if q.removeOutput != "unparseable" {
				rows = append(rows, row{"object": q.object, "set": set(q.set), "out": q.removeOutput})
			}
		}
		add("remove", c.name, c.rootTypeName, c.schema, rows)
	}
	for _, c := range validationCases {
		rows := []row{}
		for kind, objects := range map[string]any{
			"valid": c.validObjects, "invalid": c.invalidObjects, "duplicates": c.duplicatesObjects,
		} {
			rows = append(rows, row{"kind": kind, "objects": objects})
		}
		add("validate", c.name, c.rootTypeName, c.schema, rows)
	}
	b, err := json.Marshal(tables)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv("OUT"), b, 0o644); err != nil {
		t.Fatal(err)
	}
}
GO

for name in merge symdiff toset remove validate; do
	cp "$smd/typed/${name}_test.go" "$work/"
done
# These tables are inside of test functions.
sed -e 's/^\tfor i, triplet := range triplets {$/\taddMerge("deduced", "", nil, triplets)\n&/' \
	-e 's/^\tfor i, v := range tests {$/\taddFields("deduced", "", nil, tests)\n&/' \
	-e 's/^\tfor i, quint := range quints {$/\taddCompare("deduced", "", nil, quints)\n&/' \
	"$smd/typed/deduced_test.go" > "$work/deduced_test.go"

OUT="$work/tables.json" go test -mod=mod -count=1 -run '^(TestDump|Test.*Deduced)$' "$work"
gzip -9n < "$work/tables.json" > "$here/tables.json.gz"

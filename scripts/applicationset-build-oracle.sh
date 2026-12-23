#!/bin/sh
# Builds the program that answers for the original in the tests of ApplicationSets.
#
#   ARGO_CD=<checkout of Argo CD v3.6.7> scripts/applicationset-build-oracle.sh <go module> <program>
#
# The module's go.mod has the requirements of the original's and replaces the modules of the original with the checkout.
# The checkout stays as it is: an overlay adds access to a few functions that are not exported.
set -eu
: "${ARGO_CD:?a checkout of Argo CD v3.6.7}"
sources=$(cd "$(dirname "$0")" && pwd)
module=$(cd "$1" && pwd)
program=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$module/applicationset"
for part in main world slug; do
  cp "$sources/applicationset-oracle-$part.go.txt" "$module/applicationset/$part.go"
done
cp "$sources/applicationset-oracle-overlay-controllers.go.txt" "$work/controllers.go"
cp "$sources/applicationset-oracle-overlay-webhook.go.txt" "$work/webhook.go"
cat > "$work/overlay.json" <<END
{"Replace": {
  "$ARGO_CD/applicationset/controllers/zz_oracle.go": "$work/controllers.go",
  "$ARGO_CD/applicationset/webhook/zz_oracle.go": "$work/webhook.go"
}}
END
cd "$module"
go build -mod=mod -overlay "$work/overlay.json" -o "$program" ./applicationset

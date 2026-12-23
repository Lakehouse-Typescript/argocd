#!/bin/sh
# build.sh OUTPUT: builds the oracle with an overlay that gives it access to unexported functions and lets it set the clock.
# The checkout of the original stays as it is.
set -e
here=$(cd "$(dirname "$0")" && pwd)
argo=${ARGO_CD:?must be the checkout of the original}
work=$(mktemp -d)
types=$argo/pkg/apis/application/v1alpha1
sed 's/time\.Now()/OracleNow()/g' $types/types.go > "$work/types.go"
cat > "$work/overlay.json" <<JSON
{"Replace": {
  "$types/types.go": "$work/types.go",
  "$types/zz_oracle.go": "$here/v1alpha1.go",
  "$argo/util/oidc/zz_oracle.go": "$here/oidc.go",
  "$argo/util/session/zz_oracle.go": "$here/session.go",
  "$argo/server/zz_oracle.go": "$here/server.go"
}}
JSON
cd "$here/../.." && go build -mod=mod -overlay "$work/overlay.json" -o "$1" ./policy
rm -r "$work"

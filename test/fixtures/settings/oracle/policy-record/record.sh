#!/bin/sh
# record.sh NAME STATE FUNCTIONS PACKAGE...: runs the Go tests of packages and writes $OUT/NAME.jsonl. STATE is a file
# with a function that shows more of some values than JSON does, or empty.
set -e
name=$1 state=$2 funcs=$3; shift 3
argo=${ARGO_CD:?must be the checkout of the original}
work=$OUT/$name.overlay
rm -rf "$work" "$OUT/$name.jsonl"; mkdir -p "$work"
dirs=; for p in "$@"; do dirs="$dirs $argo/$p"; done
"${RECORDER:?must be the built main.go}" -out "$work" ${state:+-state "$state"} -funcs "$funcs" $dirs
pkgs=; for p in "$@"; do pkgs="$pkgs ./$p"; done
cd $argo && RECORD_FILE=$OUT/$name.jsonl go test -count=1 -p 2 -overlay "$work/overlay.json" $pkgs 2>&1 | grep -v "^time=" | tail -${LINES_SHOWN:-15}
wc -l "$OUT/$name.jsonl"

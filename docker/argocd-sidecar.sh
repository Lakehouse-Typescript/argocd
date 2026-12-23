#!/bin/sh
# Starts a program that argocd-copyutil has copied to /var/run/argocd, or to the directory of this file.
name=$(basename "$0")
lib=$(dirname "$0")/lib
[ -x "$lib/node" ] || lib=/var/run/argocd/lib
exec "$lib/node" "$lib/$name" "$@"

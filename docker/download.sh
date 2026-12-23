#!/bin/sh
# Downloads an archive, compares it with checksums.txt, and puts one program of it into bin.
# usage: download.sh <address, with ARCH for the architecture> <program>
set -eu
url=$(echo "$1" | sed "s/ARCH/$(dpkg --print-architecture)/g")
file=$(basename "$url")
curl --fail --silent --show-error --location --retry 3 --output "/tmp/$file" "$url"
grep "  $file\$" checksums.txt | (cd /tmp && sha256sum --check --strict -)
mkdir -p /tmp/unpacked bin
tar -xzf "/tmp/$file" -C /tmp/unpacked
install -m 0755 "$(find /tmp/unpacked -type f -name "$2")" "bin/$2"
rm -rf "/tmp/$file" /tmp/unpacked

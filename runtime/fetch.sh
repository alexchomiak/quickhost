#!/bin/sh
set -eu
destination=${1:-build}
version=2026-06-04
hash=b376e839b322978313d929fd20663b11ba58b75df5a46c126dd19ea2fa70ad2a
mkdir -p "$destination"
archive="$destination/quickjs-$version.tar.xz"
if [ ! -f "$archive" ]; then
    curl -fsSL "https://bellard.org/quickjs/quickjs-$version.tar.xz" -o "$archive"
fi
if command -v sha256sum >/dev/null; then
    printf '%s  %s\n' "$hash" "$archive" | sha256sum -c -
else
    printf '%s  %s\n' "$hash" "$archive" | shasum -a 256 -c -
fi
tar -xf "$archive" -C "$destination"
"$(dirname "$0")/build.sh" "$destination/quickjs-$version" "$destination/quickhost-worker"

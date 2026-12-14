#!/bin/sh
set -eu
# An unpacked, checksum-verified QuickJS source tree is the first argument.
engine=$(cd "$1" && pwd)
output=$2
worker=$(cd "$(dirname "$0")" && pwd)/worker.c
mkdir -p "$(dirname "$output")"
case "$(uname -s)" in
    Linux) platform_lib=-lseccomp ;;
    Darwin) platform_lib= ;;
    *) echo "QuickHost workers require Linux or macOS" >&2; exit 1 ;;
esac
${CC:-cc} -O2 -D_GNU_SOURCE -DCONFIG_VERSION='"2026-06-04"' -I"$engine" \
    "$worker" "$engine/quickjs.c" "$engine/dtoa.c" "$engine/libregexp.c" \
    "$engine/libunicode.c" "$engine/cutils.c" -lm -lpthread $platform_lib -o "$output"

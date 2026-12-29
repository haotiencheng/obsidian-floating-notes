#!/bin/sh
# Optional local macOS build. Run from the repository root after npm ci.
set -eu
test "$(uname -s)" = Darwin || { echo "Requires macOS" >&2; exit 1; }
headers="${NODE_INCLUDE:-$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')}"
clang -fobjc-arc -bundle -undefined dynamic_lookup -framework AppKit \
  -I"$headers" -DNAPI_VERSION=8 -o scratch-effect.node scratch-effect.m
SCRATCH_NATIVE=1 npm run build

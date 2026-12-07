#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$(opencode --version)" != "opencode v2.4.5" ]; then
  echo "Plan Manager requires OpenCode v2.4.5." >&2
  exit 1
fi
exec node scripts/configure.mjs install

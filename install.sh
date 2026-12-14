#!/bin/sh
set -eu
cd "$(dirname "$0")"
version="$(opencode --version 2>/dev/null || true)"
if ! node -e '
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(process.argv[1] || "");
  if (!m) process.exit(1);
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  const min = [2, 4, 5];
  for (let i = 0; i < 3; i++) {
    if (v[i] > min[i]) process.exit(0);
    if (v[i] < min[i]) process.exit(1);
  }
' "$version"; then
  echo "Plan Manager requires OpenCode >= v2.4.5 (found: ${version:-none})." >&2
  exit 1
fi
exec node scripts/configure.mjs install

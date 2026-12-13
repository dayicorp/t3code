#!/usr/bin/env bash
# Type-checks the relay against the upstream sources it imports, then bundles both into
# dist/relay.mjs, which runs on Node alone.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export LANG="${LANG:-en_US.UTF-8}"

"$HERE/link-deps.sh"
cd "$HERE"
"$REPO/node_modules/.bin/effect-tsgo" tsrs --noEmit -p tsconfig.json
"$REPO/node_modules/.bin/vp" pack

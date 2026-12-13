#!/usr/bin/env bash
# Links the workspace packages the relay imports into ./node_modules, so the relay resolves them
# without being a pnpm workspace member (no change to pnpm-workspace.yaml or pnpm-lock.yaml).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
[[ -d "$REPO/packages/shared/node_modules/effect" ]] || {
  echo "Workspace dependencies are missing; run the repository install first." >&2
  exit 1
}

mkdir -p "$HERE/node_modules/@t3tools" "$HERE/node_modules/@types"
ln -sfn "$REPO/packages/shared/node_modules/effect" "$HERE/node_modules/effect"
ln -sfn "$REPO/packages/contracts" "$HERE/node_modules/@t3tools/contracts"
ln -sfn "$REPO/packages/shared" "$HERE/node_modules/@t3tools/shared"
ln -sfn "$REPO/node_modules/@types/node" "$HERE/node_modules/@types/node"

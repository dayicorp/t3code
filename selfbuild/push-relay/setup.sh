#!/usr/bin/env bash
# Writes the relay's config, bearer secret and the app build env under ~/.t3push (existing files are kept).
# Usage: selfbuild/push-relay/setup.sh [https-base-url]
#   https-base-url  where the phone reaches the relay through the reverse proxy that already
#                   fronts the t3 server, e.g. https://example.com:59443/t3push. With it the app
#                   uses only this address. Without it the app uses plain http on the LAN.
set -euo pipefail

HOME_DIR="${T3PUSH_HOME:-$HOME/.t3push}"
PORT="${T3PUSH_PORT:-3774}"
REMOTE_URL="${1:-}"

umask 077
mkdir -p "$HOME_DIR"

[[ -s "$HOME_DIR/relay.secret" ]] || openssl rand -hex 32 > "$HOME_DIR/relay.secret"

if [[ -n "$REMOTE_URL" ]]; then
  [[ "$REMOTE_URL" == https://* ]] || { echo "The relay address must be https." >&2; exit 1; }
  URLS="${REMOTE_URL%/}"
  # The reverse proxy is the only client: set T3PUSH_LISTEN_HOST to the address it forwards to.
  LISTEN_HOST="${T3PUSH_LISTEN_HOST:-127.0.0.1}"
else
  LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
  URLS="http://$(scutil --get LocalHostName).local:$PORT"
  [[ -n "$LAN_IP" ]] && URLS="http://$LAN_IP:$PORT,$URLS"
  LISTEN_HOST="${T3PUSH_LISTEN_HOST:-0.0.0.0}"
fi

if [[ ! -f "$HOME_DIR/config.json" ]]; then
  KEY_FILE="$(ls "$HOME_DIR"/AuthKey_*.p8 2>/dev/null | head -1)"
  [[ -n "$KEY_FILE" ]] || { echo "No AuthKey_*.p8 in $HOME_DIR" >&2; exit 1; }
  KEY_ID="$(basename "$KEY_FILE" .p8)"; KEY_ID="${KEY_ID#AuthKey_}"
  cat > "$HOME_DIR/config.json" <<JSON
{
  "locale": "${T3PUSH_LOCALE:-zh}",
  "t3": {
    "origin": "http://127.0.0.1:3773",
    "tokenFile": "~/.t3push/t3-session.token",
    "mint": { "bin": "~/.local/bin/t3", "ttl": "365d" },
    "pollMs": 2000
  },
  "listen": { "host": "$LISTEN_HOST", "port": $PORT },
  "secretFile": "~/.t3push/relay.secret",
  "stateFile": "~/.t3push/state.json",
  "apns": {
    "keyId": "$KEY_ID",
    "teamId": "${T3CODE_SELF_BUILD_TEAM_ID:-DGUACCCZ67}",
    "bundleId": "${T3CODE_SELF_BUILD_BUNDLE_ID:-com.dayitextile.t3self}",
    "keyFile": "~/.t3push/$(basename "$KEY_FILE")",
    "environment": "sandbox"
  }
}
JSON
fi

if [[ ! -f "$HOME_DIR/app.env" ]]; then
  {
    echo "T3CODE_SELF_BUILD_PUSH_RELAY_URLS=$URLS"
    echo "T3CODE_SELF_BUILD_PUSH_RELAY_TOKEN=$(cat "$HOME_DIR/relay.secret")"
  } > "$HOME_DIR/app.env"
fi

echo "config:  $HOME_DIR/config.json"
echo "app env: $HOME_DIR/app.env (read by selfbuild/ios.sh)"
echo "build:   $(cd "$(dirname "$0")" && pwd)/build.sh, then copy dist/relay.mjs to $HOME_DIR/bin/relay.mjs"

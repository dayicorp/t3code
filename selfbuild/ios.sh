#!/usr/bin/env bash
# Builds the self-signed Release iOS app and installs it on a connected iPhone.
# Usage: selfbuild/ios.sh [device-udid]   (default: the only paired physical iPhone)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
MOBILE="$REPO/apps/mobile"
OUT="$REPO/selfbuild/out"

export LANG=en_US.UTF-8
export APP_VARIANT=production
export T3CODE_SELF_BUILD=1
export T3CODE_SELF_BUILD_TEAM_ID="${T3CODE_SELF_BUILD_TEAM_ID:-DGUACCCZ67}"
export T3CODE_SELF_BUILD_BUNDLE_ID="${T3CODE_SELF_BUILD_BUNDLE_ID:-com.dayitextile.t3self}"
export T3CODE_SELF_BUILD_APP_NAME="${T3CODE_SELF_BUILD_APP_NAME:-T3}"
export T3CODE_SELF_BUILD_ICON="${T3CODE_SELF_BUILD_ICON:-selfbuild/assets/app-icon.png}"
export T3CODE_SELF_BUILD_SPLASH_ICON="${T3CODE_SELF_BUILD_SPLASH_ICON:-selfbuild/assets/splash-icon.png}"
export T3CODE_MOBILE_UPDATES_ENABLED=0
export EXPO_PUBLIC_T3_BLOCK_REMOTE_MEDIA="${EXPO_PUBLIC_T3_BLOCK_REMOTE_MEDIA:-1}"
export EXPO_NO_GIT_STATUS=1
export EXPO_NO_TELEMETRY=1
export DO_NOT_TRACK=1

# The iPhone Duo hinge and side-bar APIs ship in the iOS 27.1 SDK; without it that layout code is compiled out.
if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode-27.1.app ]]; then
  export DEVELOPER_DIR=/Applications/Xcode-27.1.app/Contents/Developer
fi

# Self-hosted push relay addresses and bearer secret (written by push-relay/setup.sh); optional.
PUSH_RELAY_ENV="${T3PUSH_APP_ENV:-$HOME/.t3push/app.env}"
if [[ -f "$PUSH_RELAY_ENV" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$PUSH_RELAY_ENV"
  set +a
  # Inlined into the JS bundle; apps/mobile/src/features/agent-awareness/selfPushRelay.ts reads them.
  export EXPO_PUBLIC_T3_SELF_PUSH_RELAY_URLS="${T3CODE_SELF_BUILD_PUSH_RELAY_URLS:-}"
  export EXPO_PUBLIC_T3_SELF_PUSH_RELAY_TOKEN="${T3CODE_SELF_BUILD_PUSH_RELAY_TOKEN:-}"
fi

DEVICE="${1:-}"
if [[ -z "$DEVICE" ]]; then
  DEVICE="$(xcrun devicectl list devices 2>/dev/null | awk '/iPhone/ && /physical/ && /available/ {for (i=1;i<=NF;i++) if ($i ~ /^[0-9A-F]{8}-[0-9A-F]{16}$/) print $i}' | head -1)"
fi
[[ -n "$DEVICE" ]] || { echo "No available iPhone found; pass a UDID." >&2; exit 1; }

cd "$MOBILE"
npx --yes pnpm@12.26.0 exec expo prebuild --clean --platform ios

WORKSPACE="$(ls -d ios/*.xcworkspace | head -1)"
SCHEME="$(basename "$WORKSPACE" .xcworkspace)"
mkdir -p "$OUT"

# Development profiles (created via the ASC API, see README) live in selfbuild/profiles/.
for dir in "$HOME/Library/MobileDevice/Provisioning Profiles" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"; do
  mkdir -p "$dir"
  for profile in "$REPO"/selfbuild/profiles/*.mobileprovision; do
    uuid="$(security cms -D -i "$profile" 2>/dev/null | plutil -extract UUID raw -o - -)"
    cp "$profile" "$dir/$uuid.mobileprovision"
  done
done
# Run with CocoaPods' own Ruby so the xcodeproj gem it bundles is on the load path.
POD_LAUNCHER="$(sed -n 's/.*exec "\([^"]*\)".*/\1/p' "$(command -v pod)" | head -1)"
POD_GEM_HOME="$(sed -n 's/.*GEM_HOME="\([^"]*\)".*/\1/p' "$(command -v pod)" | head -1)"
POD_RUBY="$(head -1 "$POD_LAUNCHER" | sed 's/^#! *//; s/ .*//')"
GEM_HOME="$POD_GEM_HOME" "$POD_RUBY" "$REPO/selfbuild/sign.rb" "ios/$SCHEME.xcodeproj" "$T3CODE_SELF_BUILD_TEAM_ID"

# expo-dev-launcher 58.0.21 calls an iOS 27.1 SDK API (axisBehavior) behind a compiler(>=6.4) check;
# Xcode 27.0 ships Swift 6.4 with only the iOS 27.0 SDK, so that branch fails to compile there.
if ! xcodebuild -showsdks 2>/dev/null | grep -qE "iphoneos27\.[1-9]"; then
  find "$REPO/node_modules/.pnpm" -path "*expo-dev-launcher/ios/SwiftUI/Navigation/DevLauncherToolbar.swift" \
    -exec sed -i '' 's/#if os(iOS) \&\& compiler(>=6.4)/#if os(iOS) \&\& compiler(>=99)/' {} +
fi

xcodebuild \
  -workspace "$WORKSPACE" \
  -scheme "$SCHEME" \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$OUT/DerivedData" \
  build > "$OUT/xcodebuild.log" 2>&1 || {
    grep -E "error:|\*\* BUILD" "$OUT/xcodebuild.log" | tail -30 >&2
    echo "Build failed; full log: $OUT/xcodebuild.log" >&2
    exit 1
  }

APP="$(ls -d "$OUT"/DerivedData/Build/Products/Release-iphoneos/*.app | head -1)"

xcrun devicectl device install app --device "$DEVICE" "$APP"
echo "Installed $(basename "$APP") on $DEVICE"

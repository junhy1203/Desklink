#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$source_dir/../.." && pwd)"
project="$source_dir/DesklinkPad.xcodeproj"
work="${DESKLINK_IPAD_BUILD_DIR:-$root/build/ipad}"
mode="${1:-ipa}"

if [[ "$(uname -s)" != Darwin ]] || ! xcodebuild -version >/dev/null 2>&1; then
  printf '%s\n' 'Desklink for iPad requires a Mac with Xcode and the iOS SDK.' >&2
  exit 2
fi

mkdir -p "$work"
work="$(cd "$work" && pwd)"
bundle="${DESKLINK_IPAD_BUNDLE_ID:-site.junhyuk.desklink.ipad}"
arguments=(-project "$project" -scheme Desklink -derivedDataPath "$work/derived"
  "PRODUCT_BUNDLE_IDENTIFIER=$bundle")

case "$mode" in
  simulator)
    xcrun --sdk iphonesimulator --show-sdk-path >/dev/null
    xcodebuild "${arguments[@]}" -configuration Debug -destination 'generic/platform=iOS Simulator' \
      CODE_SIGNING_ALLOWED=NO build
    printf '%s\n' "$work/derived/Build/Products/Debug-iphonesimulator/Desklink.app"
    ;;
  ipa)
    : "${DESKLINK_IPAD_TEAM_ID:?Specify the Apple signing team.}"
    : "${DESKLINK_IPAD_EXPORT_OPTIONS:?Specify the export options plist for the configured signing profile.}"
    xcrun --sdk iphoneos --show-sdk-path >/dev/null
    plutil -lint "$DESKLINK_IPAD_EXPORT_OPTIONS"
    archive="$work/Desklink.xcarchive"
    export_dir="$work/export-$(date +%Y%m%d-%H%M%S)-$$"
    if [[ -n "${DESKLINK_IPAD_PROFILE_UUID:-}" ]]; then
      arguments+=(CODE_SIGN_STYLE=Manual "PROVISIONING_PROFILE_SPECIFIER=$DESKLINK_IPAD_PROFILE_UUID"
        "CODE_SIGN_IDENTITY=$DESKLINK_IPAD_CERTIFICATE_HASH")
    fi
    if [[ -n "${DESKLINK_IPAD_BUILD_NUMBER:-}" ]]; then
      arguments+=("CURRENT_PROJECT_VERSION=$DESKLINK_IPAD_BUILD_NUMBER")
    fi
    xcodebuild "${arguments[@]}" -configuration Release -destination 'generic/platform=iOS' \
      -archivePath "$archive" "DEVELOPMENT_TEAM=$DESKLINK_IPAD_TEAM_ID" archive
    xcodebuild -exportArchive -archivePath "$archive" -exportPath "$export_dir" \
      -exportOptionsPlist "$DESKLINK_IPAD_EXPORT_OPTIONS"
    set -- "$export_dir"/*.ipa
    if [[ $# != 1 || ! -f "$1" ]]; then
      printf '%s\n' 'Expected exactly one signed IPA from Xcode.' >&2
      exit 3
    fi
    check_dir="$(mktemp -d "$work/verify.XXXXXXXX")"
    ditto -x -k "$1" "$check_dir"
    app="$check_dir/Payload/Desklink.app"
    bash "$source_dir/verify.sh" "$app" "$bundle" "$DESKLINK_IPAD_TEAM_ID"
    cp "$1" "$work/Desklink-iPadOS.ipa"
    printf '%s\n' "$work/Desklink-iPadOS.ipa"
    ;;
  *)
    printf '%s\n' "Usage: bash $0 [ipa|simulator]" >&2
    exit 64
    ;;
esac

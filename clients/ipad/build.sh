#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$source_dir/../.." && pwd)"
project="$source_dir/DesklinkPad.xcodeproj"
work="${DESKLINK_IPAD_BUILD_DIR:-$root/build/ipad}"
mode="${1:-ipa}"
version="$(tr -d '\r\n' < "$root/server/VERSION")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid server/VERSION' >&2; exit 2; }

if [[ "$(uname -s)" != Darwin ]] || ! xcodebuild -version >/dev/null 2>&1; then
  printf '%s\n' 'Desklink for iPad requires a Mac with Xcode and the iOS SDK.' >&2
  exit 2
fi

mkdir -p "$work"
work="$(cd "$work" && pwd)"
bundle="${DESKLINK_IPAD_BUNDLE_ID:-site.junhyuk.desklink.ipad}"
arguments=(-project "$project" -scheme Desklink -derivedDataPath "$work/derived"
  "PRODUCT_BUNDLE_IDENTIFIER=$bundle" "MARKETING_VERSION=$version")

case "$mode" in
  simulator)
    xcrun --sdk iphonesimulator --show-sdk-path >/dev/null
    xcodebuild "${arguments[@]}" -configuration Debug -destination 'generic/platform=iOS Simulator' \
      CODE_SIGNING_ALLOWED=NO build
    printf '%s\n' "$work/derived/Build/Products/Debug-iphonesimulator/Desklink.app"
    ;;
  unsigned)
    xcrun --sdk iphoneos --show-sdk-path >/dev/null
    xcodebuild "${arguments[@]}" -configuration Release -sdk iphoneos \
      -destination 'generic/platform=iOS' ARCHS=arm64 CODE_SIGNING_ALLOWED=NO build
    stage="$(mktemp -d "$work/unsigned.XXXXXXXX")"
    trap 'rm -rf -- "$stage"' EXIT
    app="$stage/Payload/Desklink.app"
    mkdir -p "$stage/Payload"
    ditto "$work/derived/Build/Products/Release-iphoneos/Desklink.app" "$app"
    [[ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Info.plist")" == "$version" ]]
    [[ "$(/usr/libexec/PlistBuddy -c 'Print UIDeviceFamily:0' "$app/Info.plist")" == 1 ]]
    [[ "$(/usr/libexec/PlistBuddy -c 'Print UIDeviceFamily:1' "$app/Info.plist")" == 2 ]]
    [[ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleSupportedPlatforms:0' "$app/Info.plist")" == iPhoneOS ]]
    [[ ! -e "$app/embedded.mobileprovision" ]]
    binaries=("$app/Desklink")
    for binary in "${binaries[@]}"; do
      [[ "$(xcrun lipo -archs "$binary")" == arm64 ]]
      xcrun vtool -show-build "$binary" | grep -Ei '^[[:space:]]*platform[[:space:]]+IOS[[:space:]]*$'
      if codesign --display "$binary" >/dev/null 2>&1; then
        codesign --remove-signature "$binary"
      fi
      if codesign --display "$binary" >/dev/null 2>&1; then
        printf '%s\n' 'An executable still has a code signature.' >&2
        exit 3
      fi
    done
    find "$app" -type d -name _CodeSignature -prune -exec rm -rf {} +
    filename="Desklink-iPadOS-unsigned.ipa"
    ditto -c -k --norsrc --keepParent "$stage/Payload" "$stage/$filename"
    unzip -tq "$stage/$filename"
    mv -f "$stage/$filename" "$work/$filename"
    (cd "$work" && shasum -a 256 "$filename" > "$filename.sha256")
    printf '%s\n' "$work/$filename"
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
    [[ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Info.plist")" == "$version" ]]
    cp "$1" "$work/Desklink-iPadOS.ipa"
    printf '%s\n' "$work/Desklink-iPadOS.ipa"
    ;;
  *)
    printf '%s\n' "Usage: bash $0 [ipa|unsigned|simulator]" >&2
    exit 64
    ;;
esac

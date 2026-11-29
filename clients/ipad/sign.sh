#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${APPLE_TEAM_ID:?Set the signing team in the protected GitHub environment.}"
: "${APPLE_BUNDLE_ID:?Set the explicit app bundle identifier.}"
: "${BUILD_CERTIFICATE_BASE64:?Set the Apple Distribution certificate secret.}"
: "${P12_PASSWORD:?Set the certificate password secret.}"
: "${BUILD_PROVISION_PROFILE_BASE64:?Set the distribution provisioning profile secret.}"
: "${DESKLINK_IPAD_BUILD_NUMBER:?Set a unique build number.}"

method="${1:?Choose release-testing or app-store-connect.}"
case "$method" in
  release-testing|app-store-connect) ;;
  *) printf '%s\n' 'Unexpected IPA export method.' >&2; exit 64 ;;
esac

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scratch="$(mktemp -d)"
keychain="$scratch/desklink.keychain-db"
profile_path=''
original_keychains=()
while IFS= read -r line; do
  [[ "$line" =~ \"([^\"]+)\" ]] && original_keychains+=("${BASH_REMATCH[1]}")
done < <(security list-keychains -d user)

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$profile_path" ]]; then rm -f -- "$profile_path"; fi
  if (( ${#original_keychains[@]} )); then security list-keychains -d user -s "${original_keychains[@]}" || true; fi
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -f -- "$scratch"/{certificate.p12,profile.mobileprovision,profile.plist,ExportOptions.plist}
  rmdir "$scratch"
  exit "$status"
}
trap cleanup EXIT

printf '%s' "$BUILD_CERTIFICATE_BASE64" | base64 -D > "$scratch/certificate.p12"
printf '%s' "$BUILD_PROVISION_PROFILE_BASE64" | base64 -D > "$scratch/profile.mobileprovision"
security cms -D -i "$scratch/profile.mobileprovision" > "$scratch/profile.plist"
keychain_password="$(openssl rand -hex 32)"
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$scratch/certificate.p12" -k "$keychain" -P "$P12_PASSWORD" \
  -T /usr/bin/codesign -T /usr/bin/security >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null
if (( ${#original_keychains[@]} )); then
  security list-keychains -d user -s "$keychain" "${original_keychains[@]}"
else
  security list-keychains -d user -s "$keychain"
fi
unset BUILD_CERTIFICATE_BASE64 BUILD_PROVISION_PROFILE_BASE64 P12_PASSWORD keychain_password

certificate_hash="$(security find-identity -v -p codesigning "$keychain" | awk '/"Apple Distribution:/ { print $2; count++ } END { if (count != 1) exit 1 }')"
profile_uuid="$(python3 - "$scratch" "$method" "$APPLE_TEAM_ID" "$APPLE_BUNDLE_ID" "$certificate_hash" <<'PY'
import datetime, hashlib, pathlib, plistlib, sys, uuid

scratch, method, team, bundle, certificate_hash = sys.argv[1:]
scratch = pathlib.Path(scratch)
with (scratch / "profile.plist").open("rb") as stream:
    profile = plistlib.load(stream)
entitlements = profile["Entitlements"]
devices = bool(profile.get("ProvisionedDevices"))
certificates = [hashlib.sha1(cert).hexdigest().upper() for cert in profile["DeveloperCertificates"]]
valid = (
    team in profile["TeamIdentifier"]
    and entitlements.get("application-identifier") == team + "." + bundle
    and not entitlements.get("get-task-allow")
    and not profile.get("ProvisionsAllDevices")
    and devices == (method == "release-testing")
    and certificate_hash in certificates
    and profile["ExpirationDate"] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
)
if not valid:
    sys.exit("Provisioning profile does not match the team, certificate, app, or distribution method.")
identifier = str(uuid.UUID(profile["UUID"])).upper()
options = {
    "method": method,
    "destination": "export",
    "teamID": team,
    "signingStyle": "manual",
    "signingCertificate": certificate_hash,
    "provisioningProfiles": {bundle: identifier},
    "manageAppVersionAndBuildNumber": False,
}
with (scratch / "ExportOptions.plist").open("wb") as stream:
    plistlib.dump(options, stream)
print(identifier)
PY
)"
profiles="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
mkdir -p "$profiles"
candidate_profile_path="$profiles/$profile_uuid.mobileprovision"
if [[ -e "$candidate_profile_path" ]]; then
  printf '%s\n' 'The provisioning profile already exists. Use a clean macOS runner.' >&2
  exit 3
fi
profile_path="$candidate_profile_path"
cp "$scratch/profile.mobileprovision" "$profile_path"

export DESKLINK_IPAD_BUNDLE_ID="$APPLE_BUNDLE_ID" DESKLINK_IPAD_TEAM_ID="$APPLE_TEAM_ID"
export DESKLINK_IPAD_PROFILE_UUID="$profile_uuid" DESKLINK_IPAD_CERTIFICATE_HASH="$certificate_hash"
export DESKLINK_IPAD_EXPORT_OPTIONS="$scratch/ExportOptions.plist"
bash "$source_dir/build.sh" ipa

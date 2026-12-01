#!/usr/bin/env bash
set -euo pipefail

app="$1"
bundle="$2"
team="$3"
scratch="$(mktemp -d)"
trap 'rm -f -- "$scratch"/{signed,profile}.plist; rmdir "$scratch"' EXIT

codesign --verify --deep --strict "$app"
codesign -d --entitlements - --xml "$app" > "$scratch/signed.plist"
security cms -D -i "$app/embedded.mobileprovision" > "$scratch/profile.plist"
[[ "$(lipo -archs "$app/Desklink")" == arm64 ]]
python3 - "$app/Info.plist" "$scratch" "$bundle" "$team" <<'PY'
import datetime, pathlib, plistlib, sys

info_path, scratch, bundle, team = sys.argv[1:]
with open(info_path, "rb") as stream:
    info = plistlib.load(stream)
with (pathlib.Path(scratch) / "signed.plist").open("rb") as stream:
    signed = plistlib.load(stream)
with (pathlib.Path(scratch) / "profile.plist").open("rb") as stream:
    profile = plistlib.load(stream)

expected = team + "." + bundle
valid = (
    info["CFBundleIdentifier"] == bundle
    and set(info["UIDeviceFamily"]) == {1, 2}
    and signed.get("application-identifier") == expected
    and signed.get("com.apple.developer.team-identifier") == team
    and not signed.get("get-task-allow")
    and team in profile.get("TeamIdentifier", [])
    and profile["Entitlements"].get("application-identifier") == expected
    and profile["ExpirationDate"] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
)
if not valid:
    sys.exit("IPA validation failed: app, team, device family, or provisioning mismatch.")
print("Verified arm64 iPad app, Apple code signature, application identifier and provisioning expiry.")
PY

#!/usr/bin/env bash
# Builds the app and runs the selected UI tests on a Mac. No signing, IPA or distribution.
# Usage: bash scripts/ios/dev-mac.sh build|smoke|screenshot|ui [test name]
# Optional: CODEXIA_IOS_OUTPUT (result directory), CODEXIA_IOS_DEVICE_ID (Simulator UDID),
# CODEXIA_IOS_API_GENERATED=1 (the caller has just generated the Swift API).
set -euo pipefail

usage() { echo 'Usage: bash scripts/ios/dev-mac.sh build|smoke|screenshot|ui [test name]' >&2; exit 2; }
command=${1:-}
only=${2:-}
case $command in build | smoke | screenshot) [[ $# -eq 1 ]] || usage ;; ui) [[ $# -le 2 ]] || usage ;; *) usage ;; esac
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

[[ ${CODEXIA_IOS_API_GENERATED:-} == 1 ]] || bash scripts/ios/generate-api.sh
out=${CODEXIA_IOS_OUTPUT:-artifacts/ios/$command-$(date -u +%Y%m%dT%H%M%SZ)}
derived=artifacts/ios/derived-data
mkdir -p "$out"
rm -f "$derived"/Build/Products/*.xctestrun

xcodebuild -project ios/CodexiaApp/CodexiaApp.xcodeproj -scheme CodexiaAppUI \
  -destination 'generic/platform=iOS Simulator' ARCHS=arm64 -derivedDataPath "$derived" \
  -onlyUsePackageVersionsFromResolvedFile -parallel-testing-enabled NO \
  -resultBundlePath "$out/build.xcresult" build-for-testing
[[ $command != build ]] || exit 0

device=${CODEXIA_IOS_DEVICE_ID:-$(xcrun simctl list devices available -j | python3 -c \
  'import json,sys; print(next(d["udid"] for r, ds in json.load(sys.stdin)["devices"].items() if ".iOS-27-" in r for d in ds if d["name"].startswith("iPhone")))')}
xcrun simctl bootstatus "$device" -b

case $command in
  smoke) only=testAppSmoke ;;
  screenshot) only=testAppScreenshots; export TEST_RUNNER_CODEXIA_SCREENSHOTS=1 ;;
esac
runs=("$derived"/Build/Products/*.xctestrun)
attachments=discard-on-success
[[ $command != screenshot ]] || attachments=keep
python3 -I scripts/ios/xctestrun-captures.py "${runs[0]}" "$attachments"

xcodebuild -xctestrun "${runs[0]}" -destination "platform=iOS Simulator,id=$device" \
  -parallel-testing-enabled NO -collect-test-diagnostics never \
  ${only:+"-only-testing:CodexiaAppUITests/AuthoringFlowUITests/$only"} \
  -resultBundlePath "$out/tests.xcresult" test-without-building
# xcodebuild succeeds when the selection matches nothing.
xcrun xcresulttool get test-results summary --path "$out/tests.xcresult" |
  python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin)["totalTestCount"] else "no test was executed")'
[[ $command != screenshot ]] ||
  xcrun xcresulttool export attachments --path "$out/tests.xcresult" --output-path "$out/screenshots"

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
# CI builds and boots in earlier steps of this same job.
if [[ ${CODEXIA_IOS_TEST_AFTER_BUILD:-0} == 1 ]]; then
  : "${CODEXIA_IOS_DEVICE_ID:?test step requires a booted Simulator}"
  [[ $command != build ]] || usage
else
  rm -f "$derived"/Build/Products/*.xctestrun
  lock=ios/Package.resolved
  workspace=ios/CodexiaApp/CodexiaApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
  mkdir -p "$(dirname "$workspace")"
  cp "$lock" "$workspace"
  cp "$lock" "$out/Package.resolved"

  xcodebuild -project ios/CodexiaApp/CodexiaApp.xcodeproj -scheme CodexiaAppUI \
    -destination 'generic/platform=iOS Simulator' ARCHS=arm64 -derivedDataPath "$derived" \
    -onlyUsePackageVersionsFromResolvedFile -parallel-testing-enabled NO \
    -resultBundlePath "$out/build.xcresult" build-for-testing 2>&1 | tee "$out/build.log"
  python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["pins"] == json.load(open(sys.argv[2]))["pins"]' "$lock" "$workspace"
  cmp "$lock" "$out/Package.resolved" || { echo 'dev-mac: the build changed the SwiftPM lock' >&2; exit 1; }
fi
runs=("$derived"/Build/Products/*.xctestrun)
[[ ${#runs[@]} -eq 1 && -f ${runs[0]} ]] || { echo "dev-mac: expected exactly one xctestrun in $derived/Build/Products" >&2; exit 1; }
[[ $command != build ]] || exit 0

device=${CODEXIA_IOS_DEVICE_ID:-$(xcrun simctl list devices available -j | python3 -c \
  'import json,sys; print(next(d["udid"] for r, ds in json.load(sys.stdin)["devices"].items() if ".iOS-27-" in r for d in ds if d["name"].startswith("iPhone")))')}
[[ ${CODEXIA_IOS_TEST_AFTER_BUILD:-0} == 1 ]] || xcrun simctl bootstatus "$device" -b

case $command in
  smoke) only=testAppSmoke ;;
  screenshot) only=testAppScreenshots; export TEST_RUNNER_CODEXIA_SCREENSHOTS=1 ;;
esac
# The eight screen captures run only when asked for.
selection=(-skip-testing:CodexiaAppUITests/AuthoringFlowUITests/testAppScreenshots)
[[ -z $only ]] || selection=("-only-testing:CodexiaAppUITests/AuthoringFlowUITests/$only")
attachments=discard-on-success
[[ $command != screenshot ]] || attachments=keep
# Times of the wait before the first test. The runner's own log timestamps can lag on a loaded host.
echo "dev-mac: $(date -u +%T) prepare test run"
python3 -I scripts/ios/xctestrun-captures.py "${runs[0]}" "$attachments"

echo "dev-mac: $(date -u +%T) start xcodebuild"
# Unbuffered, so that the saved log keeps its last lines when the run is stopped.
NSUnbufferedIO=YES xcodebuild -xctestrun "${runs[0]}" -destination "platform=iOS Simulator,id=$device" \
  -parallel-testing-enabled NO -collect-test-diagnostics never \
  "${selection[@]}" \
  -resultBundlePath "$out/tests.xcresult" test-without-building 2>&1 | tee "$out/tests.log"
# xcodebuild succeeds when the selection matches nothing or every test skips.
xcrun xcresulttool get test-results tests --path "$out/tests.xcresult" |
  python3 -I scripts/ios/app-inventory.py "$command" "$only"
[[ $command != screenshot ]] ||
  xcrun xcresulttool export attachments --path "$out/tests.xcresult" --output-path "$out/screenshots"

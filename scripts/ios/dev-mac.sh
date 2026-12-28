#!/usr/bin/env bash
# Builds the native app incrementally on a Mac and runs selected UI tests. No signing, IPA or distribution.
# Usage: bash scripts/ios/dev-mac.sh build|smoke|screenshot|ui [test name]
#
# Environment (all optional):
#   CODEXIA_IOS_OUTPUT         result directory of this run (default: artifacts/ios/<UTC time>-<command>-<pid>)
#   CODEXIA_IOS_DERIVED_DATA   DerivedData root (default: artifacts/ios/derived-data)
#   CODEXIA_IOS_DEVICE_ID      iOS 27 iPhone Simulator to use (default: a booted one, else the first)
#   CODEXIA_IOS_BUILD_TIMEOUT / _BOOT_TIMEOUT / _TEST_TIMEOUT / _QUERY_TIMEOUT
#                              seconds (default: 1500 / 600 / 900 / 120)
#   CODEXIA_IOS_API_GENERATED  1 when the caller has just generated the Swift API (CI), so it is not repeated
#
# Images are retained for screenshot, and otherwise only for failed tests.
#
# Exit status: that of the failing tool, 1 for a failed check, 2 for usage, 124 on timeout, 130/143 when interrupted.
# Kept compatible with the bash 3.2 that ships with macOS.
set -euo pipefail

usage() { echo 'Usage: bash scripts/ios/dev-mac.sh build|smoke|screenshot|ui [test name]' >&2; exit 2; }
die() { echo "CODEXIA_IOS: $*" >&2; exit 1; }

[[ $# -eq 1 || $# -eq 2 ]] || usage
command=$1
case "$command" in build|smoke|screenshot|ui) ;; *) usage ;; esac
# Only ui takes the name of a single AuthoringFlowUITests method.
only=${2:-}
[[ $# -eq 1 || ( "$command" == ui && "$only" =~ ^[A-Za-z0-9_]+$ ) ]] || usage

build_limit=${CODEXIA_IOS_BUILD_TIMEOUT:-1500}
boot_limit=${CODEXIA_IOS_BOOT_TIMEOUT:-600}
test_limit=${CODEXIA_IOS_TEST_TIMEOUT:-900}
query_limit=${CODEXIA_IOS_QUERY_TIMEOUT:-120}
for limit in "$build_limit" "$boot_limit" "$test_limit" "$query_limit"; do
  [[ "$limit" =~ ^[1-9][0-9]*$ ]] || die "timeouts must be positive whole seconds: $limit"
done

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
project="$root/ios/CodexiaApp/CodexiaApp.xcodeproj"
lock="$project/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"

out=${CODEXIA_IOS_OUTPUT:-$root/artifacts/ios/$(date -u +%Y%m%dT%H%M%SZ)-$command-$$}
mkdir -p "$out"
out=$(cd -- "$out" && pwd)
[[ ! -e "$out/status.txt" && ! -e "$out/build.xcresult" && ! -e "$out/tests.xcresult" ]] ||
  die "the output directory already holds a run: $out"

# macOS has no timeout(1). The child gets its own process group so that a timeout or
# an interrupt stops everything it started; SIGINT first lets xcodebuild close its result bundle.
read -r -d '' RUNNER <<'PY' || true
import os, select, signal, subprocess, sys, time
limit, log, command = int(sys.argv[1]), sys.argv[2], sys.argv[4:]
errors = subprocess.STDOUT if sys.argv[3] == "1" else None
code, kill_at = None, None
# A shell background job starts with SIGINT ignored, which the child must not inherit.
signal.signal(signal.SIGINT, signal.SIG_DFL)
try:
    child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors, start_new_session=True)
except OSError as error:
    print(f"CODEXIA_IOS: {error}", file=sys.stderr)
    sys.exit(127)

def send(number):
    try:
        os.killpg(child.pid, number)
    except (ProcessLookupError, PermissionError):
        pass

def stop(status):
    global code, kill_at
    if code is None:
        code, kill_at = status, time.monotonic() + 20
        send(signal.SIGINT)

for number in (signal.SIGINT, signal.SIGTERM):
    signal.signal(number, lambda received, frame: stop(128 + received))
deadline, open_output = time.monotonic() + limit, True
with open(log, "ab") as sink:
    while True:
        if code is None and time.monotonic() > deadline:
            print(f"CODEXIA_IOS: timed out after {limit}s: {command[0]}", file=sys.stderr, flush=True)
            stop(124)
        if kill_at is not None and time.monotonic() > kill_at:
            send(signal.SIGKILL)
        if open_output and select.select([child.stdout], [], [], 0.2)[0]:
            data = os.read(child.stdout.fileno(), 65536)
            open_output = bool(data)
            sink.write(data)
            sys.stdout.buffer.write(data)
            sys.stdout.flush()
        elif child.poll() is not None:
            break
        elif not open_output:
            time.sleep(0.2)
if code is None:
    code = child.returncode if child.returncode >= 0 else 128 - child.returncode
else:
    send(signal.SIGKILL)
sys.exit(code)
PY

stage=preflight
runner=
device=
owned=0
interrupted=0
shutdown_failed=0
# Whether run() records stderr together with stdout.
merge=1

# run <seconds> <log name> <command...>
run() {
  local limit=$1 log=$2 code=0 started=$SECONDS
  shift 2
  python3 -I -c "$RUNNER" "$limit" "$out/$log" "$merge" "$@" &
  runner=$!
  wait "$runner" || code=$?
  runner=
  echo "$stage $((SECONDS - started))s exit=$code" >>"$out/timings.txt"
  return "$code"
}

# query <file> <command...> keeps the standard output of a short tool call in $out/<file>.
query() {
  local file=$1 merge=0
  shift
  rm -f "$out/$file"
  run "$query_limit" "$file" "$@" >/dev/null
}

# read_device <udid or empty> sets device, state and device_name from the current Simulator list.
read_device() {
  local selected
  query devices.json xcrun simctl list devices available -j
  selected=$(python3 -I -c '
import json, sys
wanted = sys.argv[1]
found = [d for runtime, devices in json.load(sys.stdin)["devices"].items() if ".iOS-27-" in runtime
         for d in devices if d["name"].startswith("iPhone") and (not wanted or d["udid"] == wanted)]
if found:
    d = next((d for d in found if d.get("state") == "Booted"), found[0])
    print(d["udid"], d.get("state", ""), d["name"], sep="\t")
' "$1" <"$out/devices.json")
  [[ -n "$selected" ]] || die "no available iOS 27 iPhone Simulator${1:+ with id $1}"
  IFS=$'\t' read -r device state device_name <<<"$selected"
}

# Attachments of a failed or interrupted run are exported too, as far as the result bundle allows.
export_attachments() {
  [[ -d "$out/tests.xcresult" ]] || return 0
  stage=export
  run 120 export.log xcrun xcresulttool export attachments \
    --path "$out/tests.xcresult" --output-path "$out/attachments" || return 1
  python3 -I - "$out/attachments" "$out/screenshots" <<'PY'
import json, pathlib, re, shutil, sys
source, target = map(pathlib.Path, sys.argv[1:])
target.mkdir(exist_ok=True)
for test in json.loads((source / "manifest.json").read_text()):
    for item in test["attachments"]:
        name = item.get("suggestedHumanReadableName", "")
        if not name.endswith(".png"):
            continue
        # Xcode appends "_<index>_<uuid>" to the name given by the test.
        stem = re.sub(r"_\d+_[0-9A-Fa-f-]{36}$", "", name[:-4]).removesuffix(".png").replace("/", "-")
        path, number = target / f"{stem}.png", 1
        while path.exists():
            number += 1
            path = target / f"{stem}-{number}.png"
        shutil.copyfile(source / item["exportedFileName"], path)
PY
}

finish() {
  local code=$? result=success failed_stage=$stage
  trap - EXIT
  trap '' INT TERM
  if [[ $testing -eq 1 ]]; then
    export_attachments || echo 'CODEXIA_IOS: attachments could not be exported' >&2
  fi
  # A simulator that was already running belongs to someone else.
  if [[ $owned -eq 1 ]]; then
    stage=shutdown
    if ! run 120 simulator.log xcrun simctl shutdown "$device"; then
      shutdown_failed=1
      echo "CODEXIA_IOS: could not shut down $device" >&2
    fi
  fi
  if [[ $interrupted -eq 1 ]]; then
    result='interrupted (partial results)'
  elif [[ $code -ne 0 ]]; then
    result=failed
  fi
  printf 'result=%s\nstage=%s\nexit=%s\n' "$result" "$failed_stage" "$code" >"$out/status.txt"
  [[ $shutdown_failed -eq 0 ]] || echo "shutdown=failed $device" >>"$out/status.txt"
  echo "CODEXIA_IOS: $result, results in $out" >&2
  exit "$code"
}

interrupt() {
  interrupted=1
  if [[ -n "$runner" ]]; then
    kill -TERM "$runner" 2>/dev/null || true
    wait "$runner" || true
    runner=
  fi
  exit "$1"
}

testing=0
trap finish EXIT
trap 'interrupt 130' INT
trap 'interrupt 143' TERM

cd "$root"
for tool in git python3 xcodebuild xcrun; do
  command -v "$tool" >/dev/null || die "$tool is not available; this command needs a Mac with Xcode 27"
done
query xcode-version.txt xcodebuild -version
xcode=$(<"$out/xcode-version.txt")
[[ "$xcode" =~ ^Xcode\ 27\. ]] || die "Xcode 27 is required, found: ${xcode%%$'\n'*}"
xcode_build=$(awk '/^Build version/ { print $3 }' <<<"$xcode")
query sdk-version.txt xcrun --sdk iphonesimulator --show-sdk-version
sdk=$(<"$out/sdk-version.txt")
[[ "$sdk" =~ ^27(\.|$) ]] || die "the iOS 27 Simulator SDK is required, found: $sdk"
query sdk-build.txt xcrun --sdk iphonesimulator --show-sdk-build-version
sdk_build=$(<"$out/sdk-build.txt")
[[ -f "$lock" ]] || die "the SwiftPM lock is missing: $lock"
read_device "${CODEXIA_IOS_DEVICE_ID:-}"

# Xcode keeps incremental products per worktree, Xcode build and SDK build.
derived_root=${CODEXIA_IOS_DERIVED_DATA:-$root/artifacts/ios/derived-data}
mkdir -p "$derived_root"
derived="$(cd -- "$derived_root" && pwd)/xcode-$xcode_build-sdk-$sdk-$sdk_build"
reused=no
if [[ -d "$derived" ]]; then reused=yes; fi

sha=$(git rev-parse HEAD)
dirty=no
if [[ -n "$(git status --porcelain)" ]]; then dirty=yes; fi
{
  echo "command=$command${only:+ $only}"
  echo "sha=$sha"
  echo "uncommitted_changes=$dirty"
  echo "xcode=${xcode//$'\n'/ }"
  echo "simulator_sdk=$sdk ($sdk_build)"
  echo "host=$(uname -srm)"
  echo "device=$device_name ($device)"
  echo "derived_data=$derived"
  echo "derived_data_reused=$reused"
} >"$out/environment.txt"

stage=generate
if [[ "${CODEXIA_IOS_API_GENERATED:-}" != 1 ]]; then
  # generate.sh needs PyYAML: only the pinned environment is used, whatever python3 already has.
  unset PYTHONPATH PYTHONHOME
  yaml="$(dirname -- "$derived")/pyyaml-6.0.3"
  if ! "$yaml/bin/python" -c 'import sys, yaml; sys.exit(yaml.__version__ != "6.0.3")' >/dev/null 2>&1; then
    rm -rf "$yaml"
    run "$build_limit" generate.log bash "$root/scripts/shared/python-env.sh" create python3 "$yaml" PyYAML==6.0.3
  fi
  PATH="$yaml/bin:$PATH" run "$build_limit" generate.log bash "$root/ios/CodexiaTransport/generate.sh"
fi
[[ -f "$root/ios/CodexiaTransport/Sources/CodexiaAPI/Generated/Client.swift" ]] || die 'the generated API is missing'

stage=build
cp "$lock" "$out/Package.resolved"
# Only the test run description of this build may be used.
rm -f "$derived"/Build/Products/*.xctestrun
run "$build_limit" build.log xcodebuild -project "$project" -scheme CodexiaAppUI \
  -destination 'generic/platform=iOS Simulator' ARCHS=arm64 \
  -derivedDataPath "$derived" -onlyUsePackageVersionsFromResolvedFile \
  -parallel-testing-enabled NO -showBuildTimingSummary \
  -resultBundlePath "$out/build.xcresult" build-for-testing
cmp -s "$lock" "$out/Package.resolved" || die 'the build changed the SwiftPM lock'
[[ "$command" != build ]] || exit 0

test_runs=("$derived"/Build/Products/*.xctestrun)
[[ ${#test_runs[@]} -eq 1 && -f "${test_runs[0]}" ]] || die "expected exactly one xctestrun in $derived/Build/Products"

stage=boot
# The state may have changed during the build.
read_device "$device"
if [[ "$state" == Shutdown ]]; then
  # Claimed before booting so that an interrupted boot is still shut down.
  owned=1
  boot=0
  run "$boot_limit" simulator.log xcrun simctl boot "$device" || boot=$?
  if [[ $boot -ne 0 ]]; then
    # A timed out boot may still complete, so the device stays claimed.
    [[ $boot -ne 124 ]] || exit 124
    owned=0
    # Booted by someone else in the meantime is fine; any other failure is not.
    read_device "$device"
    [[ "$state" != Shutdown ]] || exit "$boot"
  fi
fi
# Without -b this never boots a device that this run does not own.
run "$boot_limit" simulator.log xcrun simctl bootstatus "$device"

stage=test
test_args=(-xctestrun "${test_runs[0]}" -destination "platform=iOS Simulator,id=$device"
  -parallel-testing-enabled NO -collect-test-diagnostics never -resultBundlePath "$out/tests.xcresult")
case "$command" in
  smoke) test_args+=(-only-testing:CodexiaAppUITests/AuthoringFlowUITests/testAppSmoke) ;;
  screenshot)
    test_args+=(-only-testing:CodexiaAppUITests/AuthoringFlowUITests/testAppScreenshots)
    export TEST_RUNNER_CODEXIA_SCREENSHOTS=1
    ;;
  ui)
    if [[ -n "$only" ]]; then test_args+=("-only-testing:CodexiaAppUITests/AuthoringFlowUITests/$only"); fi
    ;;
esac
if [[ "$command" != screenshot ]]; then
  # Keeps Xcode's automatic captures of failed tests only.
  python3 -I - "${test_runs[0]}" <<'PY'
import plistlib, sys
with open(sys.argv[1], "rb") as file:
    description = plistlib.load(file)

def retain(node):
    if isinstance(node, dict):
        if "TestBundlePath" in node:
            node["SystemAttachmentLifetime"] = node["UserAttachmentLifetime"] = "deleteOnSuccess"
        node = list(node.values())
    if isinstance(node, list):
        for value in node:
            retain(value)

retain(description)
with open(sys.argv[1], "wb") as file:
    plistlib.dump(description, file)
PY
fi
testing=1
run "$test_limit" test.log xcodebuild "${test_args[@]}" test-without-building

stage=verify
# xcodebuild succeeds when the selection matches nothing.
query test-summary.json xcrun xcresulttool get test-results summary --path "$out/tests.xcresult"
python3 -I -c '
import json, sys
summary = json.load(open(sys.argv[1]))
if summary["totalTestCount"] - summary.get("skippedTests", 0) < 1:
    sys.exit("CODEXIA_IOS: no test was executed")
' "$out/test-summary.json"

testing=0
export_attachments || die 'attachments could not be exported'
if [[ "$command" == screenshot ]]; then
  images=("$out"/screenshots/*.png)
  [[ -f "${images[0]}" ]] || die 'the UI test attached no screenshot'
fi

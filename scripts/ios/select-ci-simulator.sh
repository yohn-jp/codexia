#!/usr/bin/env bash
# Keep the reference iPhone on the newest available iOS 27 (actions/runner-images#15553).
set -euo pipefail
device=$(xcrun simctl list devices available -j | jq -er '
  [.devices | to_entries[] | (.key | capture("[.]iOS-27-(?<minor>[0-9]+)").minor | tonumber) as $minor
   | .value[] | select(.name | startswith("iPhone")) | {name, udid, minor: $minor}]
  | max_by(.name == "iPhone 18 Pro", .minor) | .udid')
echo "CODEXIA_IOS_DEVICE_ID=$device" >> "$GITHUB_ENV"

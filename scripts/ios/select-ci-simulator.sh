#!/usr/bin/env bash
# Prefer newer iOS 27 runtimes over 27.0 on hosted runners (actions/runner-images#15553).
set -euo pipefail
device=$(xcrun simctl list devices available -j | jq -er '
  [.devices | to_entries[] | select(.key | contains(".iOS-27-"))
   | .value |= map(select(.name | startswith("iPhone"))) | select(.value != [])]
  | max_by(.key | capture("[.]iOS-27-(?<minor>[0-9]+)").minor | tonumber) | .value[0].udid')
echo "CODEXIA_IOS_DEVICE_ID=$device" >> "$GITHUB_ENV"

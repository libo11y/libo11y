#!/usr/bin/env bash
# swift-ios-check.sh: build the Swift package for iOS and run its tests on
# a simulator, then build it for iOS with the bridge traits on, which
# xcodebuild cannot turn on for a package.
#
# Usage: swift-ios-check.sh   (macOS with Xcode)
#
# It uses the first available iPhone of the newest iOS runtime, and shuts
# the simulator down again when it booted it. SWIFT_JOBS caps the build
# jobs (default: a quarter of the cores).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
cores="$(sysctl -n hw.ncpu)"
jobs="${SWIFT_JOBS:-$((cores / 4 > 0 ? cores / 4 : 1))}"
derived="$(mktemp -d)"

# simctl prints runtimes oldest first, each as "-- iOS 27.0 --" with its
# devices below as "    iPhone 17 (UDID) (Shutdown)".
udid="$(xcrun simctl list devices available | awk '
	/^-- / { ios = /^-- iOS /; first = 1 }
	ios && first && /^ +iPhone/ && match($0, /[0-9A-F]+(-[0-9A-F]+)+/) { udid = substr($0, RSTART, RLENGTH); first = 0 }
	END { print udid }
')"
[[ -n "$udid" ]] || {
	echo "swift-ios-check: no available iPhone simulator" >&2
	exit 1
}
booted=no
xcrun simctl list devices booted | grep -q "$udid" && booted=yes
cleanup() {
	[[ "$booted" == yes ]] || xcrun simctl shutdown "$udid" 2>/dev/null || true
	rm -rf -- "$derived"
}
trap cleanup EXIT

LIBO11Y_SWIFT_STRICT=1 xcodebuild test \
	-scheme libo11y-Package \
	-destination "id=$udid" \
	-derivedDataPath "$derived" \
	-parallel-testing-enabled NO \
	-jobs "$jobs" \
	CODE_SIGNING_ALLOWED=NO

LIBO11Y_SWIFT_STRICT=1 swift build -j "$jobs" \
	--traits OpenTelemetryBridge,SwiftServerBridge \
	--scratch-path "$derived/traits" \
	--sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
	--triple "$(uname -m)-apple-ios16.0-simulator"

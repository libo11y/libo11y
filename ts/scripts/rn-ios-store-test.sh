#!/usr/bin/env bash
# rn-ios-store-test.sh: test the iOS module's MetricKit report store
# (ts/packages/react-native/ios/Libo11yDiagnostics.swift) as a macOS
# program, without a simulator or an app.
#
# Usage: rn-ios-store-test.sh   (macOS with Xcode)
#
# It compiles the store with ios-tests/main.swift and runs it with the home
# directory pointed at a temporary one, which it deletes afterwards.
set -euo pipefail

package="$(cd "$(dirname "${BASH_SOURCE[0]}")/../packages/react-native" && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/libo11y-store-test.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT

mkdir -p "$tmp/home"
xcrun swiftc -swift-version 5 -o "$tmp/store-test" \
	"$package/ios/Libo11yDiagnostics.swift" \
	"$package/ios/Libo11yProcess.swift" \
	"$package/ios-tests/main.swift"
CFFIXED_USER_HOME="$tmp/home" "$tmp/store-test"

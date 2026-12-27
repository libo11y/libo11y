#!/usr/bin/env bash
# swift-check.sh: every check of the Swift package that needs no simulator.
#
# Usage: swift-check.sh [format|test|lowest|sanitize|consumer|all]   (default all)
#
#   format    swift format lint, strict
#   test      build and test with the traits off, then with both on,
#             warnings as errors
#   lowest    build and test with the oldest dependency versions the
#             manifest allows, without the OpenTelemetry bridge, whose own
#             dependency needs a newer swift-log
#   sanitize  the tests under Thread Sanitizer, then with the runtime's
#             actor data-race checks
#   consumer  separate packages that depend on this one by version: with no
#             trait, each trait and both, and one that uses a bridge
#             without its trait, which must fail and name the trait
#
# SWIFT_JOBS caps the build jobs (default: a quarter of the cores).
# With SWIFT_IMAGE set, or on a machine without swift, it runs itself in that
# container image (default swift:6.4.4), on a copy of the package, so nothing
# is written to the checkout. An image tagged with a version must report that
# version. Otherwise it runs the swift on PATH.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
what="${1:-all}"
cores="$(nproc 2>/dev/null || sysctl -n hw.ncpu)"
jobs="${SWIFT_JOBS:-$((cores / 4 > 0 ? cores / 4 : 1))}"
image="${SWIFT_IMAGE:-swift:6.4.4}"

if [[ -z "${SWIFT_CHECK_VERSION+set}" ]] && { [[ -n "${SWIFT_IMAGE:-}" ]] || ! command -v swift >/dev/null; }; then
	version=""
	[[ "$image" =~ ^swift:([0-9]+(\.[0-9]+)*) ]] && version="${BASH_REMATCH[1]}"
	command -v docker >/dev/null || {
		echo "swift-check: needs swift or docker" >&2
		exit 1
	}
	# Thread Sanitizer turns address randomisation off, which the default
	# seccomp profile forbids.
	exec docker run --rm --cpus "$jobs" --security-opt seccomp=unconfined \
		-e SWIFT_JOBS="$jobs" -e SWIFT_CHECK_VERSION="$version" -v "$repo:/repo:ro" "$image" bash -c '
			set -euo pipefail
			mkdir /work && cd /repo
			cp -r Package.swift .swift-format swift /work/
			mkdir /work/scripts && cp scripts/swift-check.sh /work/scripts/
			exec /work/scripts/swift-check.sh "$1"' _ "$what"
fi

cd "$repo"
both=(--traits OpenTelemetryBridge,SwiftServerBridge)
swift --version 2>&1 | head -n 1
if [[ -n "${SWIFT_CHECK_VERSION:-}" ]] && ! swift --version 2>&1 | grep -qF "Swift version $SWIFT_CHECK_VERSION "; then
	echo "swift-check: expected Swift $SWIFT_CHECK_VERSION" >&2
	exit 1
fi

format() {
	swift format lint --strict --parallel --recursive Package.swift swift
}

run_tests() {
	LIBO11Y_SWIFT_STRICT=1 swift test -j "$jobs"
	LIBO11Y_SWIFT_STRICT=1 swift test -j "$jobs" "${both[@]}"
}

lowest() {
	local tmp status=0
	tmp="$(mktemp -d)"
	cp -r Package.swift swift "$tmp/"
	sed -E -i.bak 's/(\.git", )(from: |\.upToNextMinor\(from: )("[0-9.]+")\)?\)/\1exact: \3)/' "$tmp/Package.swift"
	if [[ "$(grep -c 'exact: "' "$tmp/Package.swift")" -ne "$(grep -c '\.package(url:' "$tmp/Package.swift")" ]]; then
		echo "swift-check: could not pin every dependency to its lowest version" >&2
		status=1
	else
		(cd "$tmp" && swift test -j "$jobs" --traits SwiftServerBridge) || status=$?
	fi
	rm -rf -- "$tmp"
	return "$status"
}

sanitize() {
	swift test -j "$jobs" "${both[@]}" --sanitize=thread --scratch-path .build/tsan
	swift test -j "$jobs" "${both[@]}" --scratch-path .build/actors \
		-Xswiftc -enable-actor-data-race-checks
}

consumer() {
	local tmp
	tmp="$(mktemp -d)"
	trap 'rm -rf -- "$tmp"' RETURN
	mkdir -p "$tmp/libo11y"
	cp -r Package.swift swift "$tmp/libo11y/"
	(
		cd "$tmp/libo11y"
		git init -q
		git config gc.auto 0
		git config maintenance.auto false
		git add -A
		git -c user.name=check -c user.email=check@invalid -c commit.gpgsign=false commit -qm check
		git tag 0.0.1
	)
	local traits product pins
	for traits in "" OpenTelemetryBridge SwiftServerBridge OpenTelemetryBridge,SwiftServerBridge; do
		app "$tmp" "$traits" Libo11y 'import Libo11y
print(libo11yVersion)'
		(cd "$tmp/app" && swift build -j "$jobs" >"$tmp/log" 2>&1) || {
			cat "$tmp/log"
			echo "swift-check: a consumer with traits '$traits' does not build" >&2
			return 1
		}
		pins="$(grep -o '"identity" : "[^"]*"' "$tmp/app/Package.resolved" | cut -d'"' -f4 | sort | tr '\n' ' ')"
		echo "swift-check: consumer with traits '$traits' resolves: $pins"
		if [[ -z "$traits" && "$pins" != "libo11y swift-log " ]]; then
			echo "swift-check: a consumer without traits must resolve only swift-log" >&2
			return 1
		fi
	done
	for product in OpenTelemetry SwiftServer; do
		local bridge="${product/OpenTelemetry/OpenTelemetryBridge}"
		bridge="${bridge/%SwiftServer/SwiftServerBridge}"
		app "$tmp" "" "Libo11y$product" "import Libo11y$product
print($bridge.self)"
		if (cd "$tmp/app" && swift build -j "$jobs" >"$tmp/log" 2>&1); then
			echo "swift-check: Libo11y$product builds without its trait" >&2
			return 1
		fi
		grep -q "Turn on the $bridge trait" "$tmp/log" || {
			cat "$tmp/log"
			echo "swift-check: the error does not name the $bridge trait" >&2
			return 1
		}
	done
	echo "swift-check: a bridge without its trait fails and names the trait"
}

# app DIR TRAITS PRODUCT MAIN: write a consumer package to DIR/app.
app() {
	local list=""
	[[ -z "$2" ]] || list=", traits: [\"${2//,/\", \"}\"]"
	rm -rf -- "$1/app"
	mkdir -p "$1/app/Sources/app"
	printf '%s\n' "$4" >"$1/app/Sources/app/main.swift"
	cat >"$1/app/Package.swift" <<SWIFT
// swift-tools-version: 6.2
import PackageDescription
let package = Package(
  name: "app", platforms: [.macOS(.v13)],
  dependencies: [.package(url: "file://$1/libo11y", exact: "0.0.1"$list)],
  targets: [.executableTarget(name: "app", dependencies: [.product(name: "$3", package: "libo11y")])])
SWIFT
}

case "$what" in
format) format ;;
test) run_tests ;;
lowest) lowest ;;
sanitize) sanitize ;;
consumer) consumer ;;
all)
	format
	run_tests
	lowest
	sanitize
	consumer
	;;
*)
	echo "usage: swift-check.sh [format|test|lowest|sanitize|consumer|all]" >&2
	exit 2
	;;
esac

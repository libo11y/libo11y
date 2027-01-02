#!/usr/bin/env bash
# swift-check.sh: every check of the Swift package that needs no simulator.
#
# Usage: swift-check.sh [format|test|lowest|sanitize|consumer|all]   (default all)
#
#   format    swift format lint, strict
#   test      build and test with the traits off, then with both on,
#             warnings as errors. On Linux, also check that linking the
#             package leaves a host's own use of libcurl alone
#   lowest    the same with the oldest dependency versions the manifest
#             allows. The OpenTelemetry bridge runs apart, without swift-log
#             pinned, because opentelemetry-swift needs a newer one
#   sanitize  the tests under Thread Sanitizer, then Address Sanitizer, then
#             with the runtime's actor data-race checks
#   consumer  separate packages that depend on this one by version. With no
#             trait, each trait and both, one links the core, HTTP, testing and each
#             enabled bridge, runs, and must resolve only the packages those
#             need. One that uses a bridge without its trait must fail and
#             name the trait. On Linux one also links the Swift runtime
#             statically. swift-export_test.sh runs the one without a trait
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
			cp -r Package.swift .swift-format swift conformance /work/
			mkdir /work/scripts && cp scripts/swift-check.sh scripts/swift-curl-host_test.sh scripts/swift-export_test.sh /work/scripts/
			exec /work/scripts/swift-check.sh "$1"' _ "$what"
fi

cd "$repo"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
both=OpenTelemetryBridge,SwiftServerBridge
# The tests of a copy of the package need this to find the shared cases.
export LIBO11Y_CONFORMANCE_DIR="$repo/conformance"
swift --version 2>&1 | head -n 1
if [[ -n "${SWIFT_CHECK_VERSION:-}" ]] && ! swift --version 2>&1 | grep -qF "Swift version $SWIFT_CHECK_VERSION "; then
	echo "swift-check: expected Swift $SWIFT_CHECK_VERSION" >&2
	exit 1
fi

format() {
	swift format lint --strict --parallel --recursive Package.swift swift
}

# traits_test TRAITS [ARG...]: test, and have the tests check that exactly
# TRAITS are on.
traits_test() {
	local traits="$1"
	shift
	LIBO11Y_EXPECT_TRAITS="$traits" swift test -j "$jobs" ${traits:+--traits "$traits"} "$@"
}

# strict_test TRAITS [ARG...]: the same with warnings as errors.
strict_test() {
	LIBO11Y_SWIFT_STRICT=1 traits_test "$@"
}

run_tests() {
	strict_test ""
	strict_test "$both"
	if [[ "$(uname)" == Linux ]]; then
		scripts/swift-curl-host_test.sh
	fi
}

# pin DIR PATTERN: rewrite the manifest in DIR to the lowest version of every
# dependency whose URL matches PATTERN, and fail when it changed none.
pin() {
	sed -E -i.bak "/$2/s/(\\.git\", )(from: |\\.upToNextMinor\\(from: )(\"[0-9.]+\")\\)?\\)/\\1exact: \\3)/" "$1/Package.swift"
	if [[ "$(grep -E "$2" "$1/Package.swift" | grep -c 'exact: "')" -ne "$(grep -E "$2" "$1/Package.swift" | grep -c '\.package(url:')" ]] ||
		cmp -s "$1/Package.swift" "$1/Package.swift.bak"; then
		echo "swift-check: could not pin $2 to its lowest version" >&2
		return 1
	fi
}

lowest() {
	local tmp="$scratch/lowest"
	mkdir -p "$tmp"
	mkdir "$tmp/a" "$tmp/b"
	cp -r Package.swift swift "$tmp/a/"
	cp -r Package.swift swift "$tmp/b/"
	pin "$tmp/a" 'github.com'
	(cd "$tmp/a" && strict_test SwiftServerBridge)
	pin "$tmp/b" 'opentelemetry-swift\.git'
	(cd "$tmp/b" && strict_test OpenTelemetryBridge)
}

sanitize() {
	local kind
	# XCTest's own runner leaks when it starts, even with no XCTest case.
	mkdir -p .build
	# Swift stores the address of what counts the weak references of an object
	# in a form that the leak check does not see, so it reports every object
	# with one that is still in use. It reports the object too when that leaks.
	printf 'leak:%s\n' libXCTest formWeakReference >.build/lsan-suppressions
	export LSAN_OPTIONS="suppressions=$PWD/.build/lsan-suppressions:print_suppressions=0"
	for kind in thread address; do
		traits_test "$both" --sanitize="$kind" --scratch-path ".build/$kind"
	done
	traits_test "$both" --scratch-path .build/actors \
		-Xswiftc -enable-actor-data-race-checks
}

consumer() {
	local tmp="$scratch/consumer"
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
	local traits want pins bridge
	while IFS='|' read -r traits want; do
		app "$tmp" "$traits" "$traits"
		(cd "$tmp/app" && swift run -j "$jobs" app >"$tmp/log" 2>&1) || {
			cat "$tmp/log"
			echo "swift-check: a consumer with traits '$traits' does not build and run" >&2
			return 1
		}
		grep -qx "uses:$traits" "$tmp/log" || {
			cat "$tmp/log"
			echo "swift-check: a consumer with traits '$traits' did not run the bridges it links" >&2
			return 1
		}
		pins="$(grep -o '"identity" : "[^"]*"' "$tmp/app/Package.resolved" | cut -d'"' -f4 | sort | paste -sd' ' -)"
		if [[ "$pins" != "$want" ]]; then
			echo "swift-check: a consumer with traits '$traits' resolves '$pins', want '$want'" >&2
			return 1
		fi
		if [[ -z "$traits" ]]; then
			telemetry "$tmp" || return 1
			scripts/swift-export_test.sh "$(cd "$tmp/app" && swift build --show-bin-path)/app" || return 1
		fi
		echo "swift-check: consumer with traits '$traits' runs and resolves: $pins"
	done <<-'WANT'
		|libo11y swift-log
		OpenTelemetryBridge|libo11y opentelemetry-swift swift-atomics swift-log swift-protobuf
		SwiftServerBridge|libo11y swift-distributed-tracing swift-log swift-metrics
		OpenTelemetryBridge,SwiftServerBridge|libo11y opentelemetry-swift swift-atomics swift-distributed-tracing swift-log swift-metrics swift-protobuf
	WANT
	if [[ "$(uname)" == Linux ]]; then
		app "$tmp" "" ""
		(cd "$tmp/app" && swift build -j "$jobs" --static-swift-stdlib) >"$tmp/log" 2>&1 && "$tmp/app/.build/debug/app" >/dev/null || {
			cat "$tmp/log"
			echo "swift-check: a consumer that links the Swift runtime statically does not build and run" >&2
			return 1
		}
		echo "swift-check: a consumer that links the Swift runtime statically runs"
	fi
	for bridge in OpenTelemetryBridge SwiftServerBridge; do
		app "$tmp" "" "$bridge"
		if (cd "$tmp/app" && swift build -j "$jobs" >"$tmp/log" 2>&1); then
			echo "swift-check: $bridge builds without its trait" >&2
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

# telemetry DIR: the consumer in DIR/app sets libo11y up in a process whose
# environment tries to change everything. A handle from the process
# environment follows it, and a hermetic one does not.
telemetry() {
	local trace=4bf92f3577b34da6a3ce929d0e0e4736 bin out
	bin="$(cd "$1/app" && swift build --show-bin-path)/app"
	out="$(env TRACEPARENT="00-$trace-00f067aa0ba902b7-01" OTEL_SERVICE_NAME=from-env OTEL_TRACES_SAMPLER=always_off \
		OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=staging OTEL_PROPAGATORS=none OTEL_SDK_DISABLED=true \
		OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=0 OTEL_TRACES_EXPORTER=none "$bin" telemetry)" || return 1
	local want
	for want in '"event.name":"o11y.telemetry.configured"' '"service.name":"from-env"' '"o11y.config.sampler":"always_off"' \
		'"msg":"order placed"' 'hermetic: sampled traceparent,tracestate,baggage parentbased_always_on' \
		'recorder: GET /items/{id}'; do
		grep -qF -- "$want" <<<"$out" || {
			echo "swift-check: the telemetry of a consumer lacks $want:" >&2
			echo "$out" >&2
			return 1
		}
	done
	if grep -qF -e "$trace" -e '10.0.0.1' <<<"$out"; then
		echo "swift-check: a consumer took TRACEPARENT as a parent, or wrote personal data:" >&2
		echo "$out" >&2
		return 1
	fi
	echo "swift-check: a consumer writes telemetry, and its hermetic handle ignores the environment"
}

# app DIR TRAITS BRIDGES: write a consumer package to DIR/app that turns on
# TRAITS and links the core and BRIDGES, both comma-separated.
app() {
	local list="" products='.product(name: "Libo11y", package: "libo11y"), .product(name: "Libo11yRegistry", package: "libo11y")' imports="" uses="" bridge
	products+=', .product(name: "Libo11yHTTP", package: "libo11y"), .product(name: "Libo11yTesting", package: "libo11y")'
	[[ -z "$2" ]] || list=", traits: [\"${2//,/\", \"}\"]"
	for bridge in ${3//,/ }; do
		products+=", .product(name: \"Libo11y${bridge%Bridge}\", package: \"libo11y\")"
		imports+="import Libo11y${bridge%Bridge}"$'\n'
		uses+="if $bridge.isEnabled { used.append(\"$bridge\") }"$'\n'
	done
	rm -rf -- "$1/app"
	mkdir -p "$1/app/Sources/app"
	cat >"$1/app/Sources/app/main.swift" <<-SWIFT
		import Foundation
		import Libo11y
		import Libo11yRegistry
		$imports
		if CommandLine.arguments.last != "late" { Libo11y.prepare() }
		var used: [String] = []
		$uses
		if CommandLine.arguments.contains("telemetry") { try runTelemetry() }
		if CommandLine.arguments.dropFirst().first == "export" {
		  try await runExport(CommandLine.arguments.last ?? "")
		  exit(0)
		}
		if try fromCode().attributes != fromYAML().attributes { used.append("a wrong registry") }
		print("uses:" + used.joined(separator: ","), libo11yVersion.isEmpty ? "no version" : "", separator: "")
	SWIFT
	cp swift/Tests/ExportProgram/Export.swift "$1/app/Sources/app/"
	# Each product alone must also give the names and types of the modules that are not products.
	cat >"$1/app/Sources/app/Core.swift" <<-'SWIFT'
		import Libo11y
		let mode = PIIMode.drop
		func fromCode() throws -> AppRegistry {
		  try AppRegistry(
		    namespace: "shop",
		    attributes: [.init("shop.id", type: .int, sensitivity: Spec.Sensitivity.public, cardinality: .unbounded)])
		}
	SWIFT
	cat >"$1/app/Sources/app/Telemetry.swift" <<-'SWIFT'
		import Libo11y
		import Libo11yHTTP
		import Libo11yTesting
		func runTelemetry() throws {
		  let telemetry = try Libo11y.setup(Libo11y.Options())
		  telemetry.withSpan("order") { _ in
		    telemetry.event("order placed", attributes: ["host.ip": "10.0.0.1", "items": 3])
		  }
		  var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
		  options.environment = .hermetic
		  let hermetic = try Libo11y.make(options)
		  let isSampled = hermetic.withSpan("order") { $0.isRecording && $0.context?.isSampled == true }
		  let configuration = hermetic.effectiveConfiguration
		  let shown = ["propagators", "sampler"].compactMap { configuration["o11y.config." + $0] }
		  print("hermetic:", isSampled ? "sampled" : "not sampled", shown.joined(separator: " "))
		  let recorder = try Recorder(temporality: Libo11y.Temporality.cumulative)
		  let server = HTTPServer(recorder.telemetry, canonicalLine: true)
		  let request = server.begin(method: "GET", path: "/items/123", route: "/items/{id}")
		  request.end(status: 200)
		  try recorder.assertConforms()
		  let metrics: [Libo11y.MetricData] = recorder.collect()
		  try recorder.assertTriangle(in: metrics, metric: "http.server.request.duration")
		  let span: Libo11y.SpanData? = recorder.spans.first
		  print("recorder:", span?.name ?? "missing")
		}
	SWIFT
	cat >"$1/app/Sources/app/Registry.swift" <<-'SWIFT'
		import Libo11yRegistry
		let otherMode = PIIMode.allow
		let sensitivity = Spec.Sensitivity.public
		func fromYAML() throws -> AppRegistry {
		  try AppRegistry(
		    yaml: "{schema: libo11y.app-registry/v1, namespace: shop, attributes: {shop.id: {type: int, sensitivity: public, cardinality: unbounded}}}")
		}
	SWIFT
	cat >"$1/app/Package.swift" <<-SWIFT
		// swift-tools-version: 6.2
		import PackageDescription
		let package = Package(
		  name: "app", platforms: [.macOS(.v13)],
		  dependencies: [.package(url: "file://$1/libo11y", exact: "0.0.1"$list)],
		  targets: [
		    .executableTarget(
		      name: "app", dependencies: [$products],
		      swiftSettings: [.enableUpcomingFeature("MemberImportVisibility")])
		  ])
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

// swift-tools-version: 6.2.4
//
// The libo11y Swift package. SwiftPM reads a manifest only at the root of a repository, so this one
// is here and its sources are in swift/. Consumers add
//
//   .package(url: "https://github.com/libo11y/libo11y.git", from: "0.1.0")
//
// and SwiftPM finds versions in the plain X.Y.Z tags, which only the Swift package uses.

import PackageDescription

/// The traits that add a bridge and its dependencies. Both are off by default, so an app that uses
/// neither downloads neither.
let openTelemetryBridge = "OpenTelemetryBridge"
let swiftServerBridge = "SwiftServerBridge"

/// `make swift-check` sets this. A consumer does not, so a warning that a newer compiler adds cannot
/// break its build.
let strict = Context.environment["LIBO11Y_SWIFT_STRICT"] != nil
let settings: [SwiftSetting] = strict ? [.treatAllWarnings(as: .error)] : []
let cSettings: [CSetting] =
  strict ? [.treatAllWarnings(as: .error), .enableWarning("all"), .enableWarning("extra")] : []

let package = Package(
  name: "libo11y",
  platforms: [.iOS(.v16), .macOS(.v13)],
  products: [
    .library(name: "Libo11y", targets: ["Libo11y"]),
    .library(name: "Libo11yHTTP", targets: ["Libo11yHTTP"]),
    .library(name: "Libo11yRegistry", targets: ["Libo11yRegistry"]),
    .library(name: "Libo11yRUM", targets: ["Libo11yRUM"]),
    .library(name: "Libo11yTesting", targets: ["Libo11yTesting"]),
    .library(name: "Libo11yOpenTelemetry", targets: ["Libo11yOpenTelemetry"]),
    .library(name: "Libo11ySwiftServer", targets: ["Libo11ySwiftServer"]),
  ],
  traits: [
    .trait(name: openTelemetryBridge, description: "Route code written for OpenTelemetryApi into libo11y."),
    .trait(name: swiftServerBridge, description: "Route swift-distributed-tracing and swift-metrics into libo11y."),
    .default(enabledTraits: []),
  ],
  dependencies: [
    .package(url: "https://github.com/apple/swift-log.git", from: "1.12.0"),
    .package(url: "https://github.com/open-telemetry/opentelemetry-swift.git", .upToNextMinor(from: "3.0.0")),
    .package(url: "https://github.com/apple/swift-distributed-tracing.git", from: "1.4.0"),
    .package(url: "https://github.com/apple/swift-metrics.git", from: "2.5.0"),
    // Only the tests use it, to read what the exporters send. An application does not download it.
    .package(url: "https://github.com/apple/swift-protobuf.git", from: "1.41.0"),
  ],
  targets: [
    // The specification's names and tables, written by go/internal/specgen.
    .target(name: "Libo11ySpec", path: "swift/Sources/Libo11ySpec", swiftSettings: settings),
    // The sensitivity policy and the application registry rules.
    .target(
      name: "Libo11yPolicy", dependencies: ["Libo11ySpec"], path: "swift/Sources/Libo11yPolicy",
      swiftSettings: settings),
    .systemLibrary(
      name: "CLibo11yZlib", path: "swift/Sources/CLibo11yZlib",
      providers: [.apt(["zlib1g-dev"]), .yum(["zlib-devel"])]),
    // libcurl, which exports on Linux. It is empty elsewhere.
    .target(
      name: "CLibo11yCurl", path: "swift/Sources/CLibo11yCurl", cSettings: cSettings,
      linkerSettings: [
        .linkedLibrary("curl", .when(platforms: [.linux])), .linkedLibrary("dl", .when(platforms: [.linux])),
      ]),
    // The signal handler of a shutdown. Swift code cannot run in one.
    .target(name: "CLibo11ySignal", path: "swift/Sources/CLibo11ySignal", cSettings: cSettings),
    .target(
      name: "Libo11y",
      dependencies: [
        "Libo11ySpec", "Libo11yPolicy", "CLibo11yZlib", "CLibo11yCurl", "CLibo11ySignal",
        .product(name: "Logging", package: "swift-log"),
      ],
      path: "swift/Sources/Libo11y", swiftSettings: settings),
    .target(
      name: "Libo11yHTTP", dependencies: ["Libo11y"], path: "swift/Sources/Libo11yHTTP",
      swiftSettings: settings),
    .target(
      name: "Libo11yRegistry", dependencies: ["Libo11ySpec", "Libo11yPolicy"], path: "swift/Sources/Libo11yRegistry",
      swiftSettings: settings),
    .target(
      name: "Libo11yTesting", dependencies: ["Libo11y", "CLibo11yZlib"], path: "swift/Sources/Libo11yTesting",
      swiftSettings: settings),
    // RUM without UIKit, so its tests run on Linux.
    .target(
      name: "Libo11yRUMEngine", dependencies: ["Libo11y"], path: "swift/Sources/Libo11yRUMEngine",
      swiftSettings: settings),
    // Reads what iOS tells a process about its start before iOS removes it.
    .target(name: "CLibo11yStart", path: "swift/Sources/CLibo11yStart", cSettings: cSettings),
    .target(
      name: "Libo11yRUM", dependencies: ["Libo11yRUMEngine", "CLibo11yStart"], path: "swift/Sources/Libo11yRUM",
      swiftSettings: settings),
    .target(
      name: "Libo11yOpenTelemetry",
      dependencies: [
        "Libo11y",
        .product(
          name: "OpenTelemetryApi", package: "opentelemetry-swift",
          condition: .when(traits: [openTelemetryBridge])),
      ],
      path: "swift/Sources/Libo11yOpenTelemetry", swiftSettings: settings),
    .target(
      name: "Libo11ySwiftServer",
      dependencies: [
        "Libo11y",
        .product(
          name: "Tracing", package: "swift-distributed-tracing", condition: .when(traits: [swiftServerBridge])),
        .product(name: "CoreMetrics", package: "swift-metrics", condition: .when(traits: [swiftServerBridge])),
      ],
      path: "swift/Sources/Libo11ySwiftServer", swiftSettings: settings),
    // Starts libcurl before the test runner has threads.
    .target(
      name: "CLibo11yTestStart", dependencies: ["CLibo11yCurl"], path: "swift/Tests/CLibo11yTestStart",
      cSettings: cSettings),
    .testTarget(
      name: "Libo11yTests",
      dependencies: [
        "CLibo11yTestStart",
        "Libo11y", "Libo11yHTTP", "Libo11yRegistry", "Libo11yTesting", "Libo11yPolicy", "Libo11ySpec",
        .product(name: "SwiftProtobuf", package: "swift-protobuf"),
      ],
      path: "swift/Tests/Libo11yTests", swiftSettings: settings),
    .testTarget(
      name: "Libo11yRUMTests", dependencies: ["Libo11yRUMEngine", "Libo11yRUM", "CLibo11yStart"],
      path: "swift/Tests/Libo11yRUMTests", swiftSettings: settings),
    .testTarget(
      name: "Libo11yBridgeTests", dependencies: ["Libo11yOpenTelemetry", "Libo11ySwiftServer"],
      path: "swift/Tests/Libo11yBridgeTests", swiftSettings: settings),
  ],
  swiftLanguageModes: [.v6]
)

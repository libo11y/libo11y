import Foundation
import Testing

@testable import Libo11y
@testable import Libo11yPolicy

private func resource(
  _ options: Libo11y.Options, _ variables: [String: String] = [:], report: (String) -> Void = { _ in }
) throws -> Resource {
  try Resource(options, variables: variables, policy: SensitivityPolicy(mode: options.piiMode), report: report)
}

private let shop = Libo11y.Options(serviceName: "shop", deploymentEnvironment: .test)

@Suite struct ResourceTests {
  @Test func optionsWinOverTheEnvironment() throws {
    let variables = [
      "OTEL_RESOURCE_ATTRIBUTES":
        "service.name=attr,deployment.environment.name=production,service.version=1.2,team = a%20b ,telemetry.sdk.name=x",
      "OTEL_SERVICE_NAME": " env ",
    ]
    var options = Libo11y.Options()
    var found = try resource(options, variables)
    #expect(found.attributes["service.name"] == .string("env"))
    #expect(found.attributes["team"] == .string("a b"))
    #expect(found.attributes["telemetry.sdk.name"] == .string("x"))
    #expect(!found.usesVersionFallback)

    options.serviceName = "option"
    options.deploymentEnvironment = "staging"
    options.resourceAttributes = ["service.version": .string("2"), "team": .string("c")]
    found = try resource(options, variables)
    #expect(found.attributes["service.name"] == .string("option"))
    #expect(found.attributes["deployment.environment.name"] == .string("staging"))
    #expect(found.attributes["service.version"] == .string("2") && found.attributes["team"] == .string("c"))
  }

  @Test func describesTheSDKAndTheProcess() throws {
    let attributes = try resource(shop).attributes
    #expect(attributes["telemetry.sdk.language"] == .string("swift"))
    #expect(attributes["service.version"] == .string("0.0.0-unknown"))
    #if os(macOS) || os(Linux)
      #expect(attributes["host.name"] != nil)
    #else
      #expect(attributes["host.name"] == nil)
    #endif
    #expect(try resource(shop).attributes["service.instance.id"] == attributes["service.instance.id"])
  }

  @Test(
    arguments: [
      (nil, "production", Libo11yError.noServiceName), (" ", "production", .noServiceName),
      ("unknown_service:x", "production", .noServiceName), ("shop", nil, .noEnvironment),
      ("shop", "prod", .invalidEnvironment("prod", allowed: ["development", "production", "qa", "staging", "test"])),
    ] as [(String?, String?, Libo11yError)])
  func requiresAnIdentity(_ name: String?, _ environment: String?, _ error: Libo11yError) throws {
    var options = Libo11y.Options(serviceName: name)
    options.deploymentEnvironment = environment
    options.additionalEnvironments = ["qa"]
    #expect(throws: error) { try resource(options) }
    options.requiresIdentity = false
    #expect(try resource(options).identityViolations.count == (name == "shop" || environment != nil ? 1 : 2))
  }

  @Test func theErrorsAreGos() {
    #expect(
      Libo11yError.invalidEnvironment("p\"", allowed: ["a", "b"]).description
        == #"o11y: deployment environment not in the allowed set: "p\"" (allowed: a, b)"#)
  }

  @Test func appliesThePolicy() throws {
    var options = shop
    options.resourceAttributes = ["host.ip": .string("10.0.0.1")]
    let found = try resource(options)
    #expect(found.attributes["host.ip"] == nil && found.violations.pii == 1)
  }

  @Test func reportsABadEnvironmentVariable() throws {
    var reports: [String] = []
    let found = try resource(shop, ["OTEL_RESOURCE_ATTRIBUTES": "bad,a=%zz,=x,b=1=2"]) { reports.append($0) }
    #expect(reports.count == 2)
    #expect(found.attributes["a"] == .string("%zz") && found.attributes["b"] == .string("1=2"))
  }

  @Test func findsTheContainer() {
    let id = String(repeating: "ab", count: 32)
    let layer = String(repeating: "cd", count: 32)
    #expect(containerID(in: "12:cpu:/docker/\(id)\n") == id)
    #expect(containerID(in: "0::/system.slice/docker-\(id).scope") == id)
    #expect(containerID(in: "1:name=systemd:/kubepods/besteffort/pod1/cri-containerd:\(id)") == id)
    #expect(containerID(in: "0::/\n1:cpu:/user.slice") == nil)
    let overlay = "1 0 0:1 / / rw - overlay o rw,upperdir=/var/lib/docker/overlay2/\(layer)/diff"
    #expect(containerID(in: overlay) == nil)
    #expect(containerID(in: overlay + "\n2 1 0:1 /var/lib/docker/containers/\(id)/hostname /etc/hostname rw") == id)
  }

  @Test func matchesTheInstanceIDVectors() throws {
    struct Case: Decodable { let name, k8s_pod_uid, k8s_pod_name, k8s_namespace_name, want: String }
    let cases = try Conformance.vectors("instance-id", as: [Case].self)
    #expect(cases.count >= 4)
    for example in cases {
      let id = instanceID(
        podUID: example.k8s_pod_uid, podName: example.k8s_pod_name, namespace: example.k8s_namespace_name)
      #expect(id == example.want, "\(example.name)")
    }
    #expect(UUID(uuidString: instanceID(podUID: "", podName: "", namespace: "x")) != nil)
  }

  @Test(arguments: [0, 1, 55, 56, 63, 64, 119, 120])
  func hashesEveryPadding(_ count: Int) {
    let want = [
      0: "da39a3ee5e6b4b0d3255bfef95601890afd80709", 1: "86f7e437faa5a7fce15d1ddcb9eaeaea377667b8",
      55: "c1c8bbdc22796e28c0e15163d20899b65621d65a", 56: "c2db330f6083854c99d4b5bfb6e8f29f201be699",
      63: "03f09f5b158a7a8cdad920bddc29b81c18a551f5", 64: "0098ba824b5c16427bd7a1122a5a442a25ec644d",
      119: "ee971065aaa017e0632a8ca6c77bb3bf8b1dfc56", 120: "f34c1488385346a55709ba056ddd08280dd4c6d6",
    ]
    let digest = sha1([UInt8](repeating: UInt8(ascii: "a"), count: count))
    #expect(digest.map { String(format: "%02x", $0) }.joined() == want[count])
  }

  @Test func matchesTheEndpointVectors() throws {
    struct Case: Decodable {
      let input, want: String
      enum CodingKeys: String, CodingKey { case input = "in", want }
    }
    let cases = try Conformance.vectors("endpoint-sanitize", as: [Case].self)
    #expect(cases.count > 20)
    for example in cases { #expect(sanitizedEndpoint(example.input) == example.want, "\(example.input)") }
  }
}

import Foundation
import Libo11yPolicy
import Libo11ySpec

/// Who sends the telemetry. Every signal of a handle carries the same resource.
struct Resource: Sendable {
  let attributes: [String: AttributeValue]
  /// Whether no version was found, so `service.version` holds the fallback.
  let usesVersionFallback: Bool
  /// What the policy dropped or replaced.
  let violations: Violations
  /// The identity rules that are not met, by the value of `o11y.rule`.
  let identityViolations: [String]

  /// The resource of a handle that sends nothing.
  static let empty = Resource(attributes: [:])

  /// Has these attributes, without the checks and the policy.
  init(attributes: [String: AttributeValue]) {
    (self.attributes, usesVersionFallback, violations, identityViolations) = (attributes, false, Violations(), [])
  }

  static let fallbackVersion = "0.0.0-unknown"

  /// Finds the attributes, checks the identity and applies `policy`. `report` gets each problem that does
  /// not stop setup.
  init(
    _ options: Libo11y.Options, variables: [String: String], policy: SensitivityPolicy, report: (String) -> Void
  ) throws(Libo11yError) {
    // Later sources win over earlier ones.
    var found = Self.detected()
    if let list = variables["OTEL_RESOURCE_ATTRIBUTES"] {
      found.merge(Self.parse(list, report: report)) { _, new in new }
    }
    let named = [
      ("service.name", variables["OTEL_SERVICE_NAME"]), ("service.name", options.serviceName),
      ("service.version", options.serviceVersion), ("service.namespace", options.serviceNamespace),
      (Spec.Environment.key, options.deploymentEnvironment),
    ]
    for (key, value) in named {
      if let value = value.map(trimmed), !value.isEmpty { found[key] = .string(value) }
    }
    found.merge(options.resourceAttributes) { _, new in new }

    func text(_ key: String) -> String {
      if case .string(let text) = found[key] { text } else { "" }
    }
    identityViolations = try Self.checkIdentity(
      serviceName: trimmed(text("service.name")), environment: text(Spec.Environment.key), options)
    usesVersionFallback = trimmed(text("service.version")).isEmpty
    if usesVersionFallback { found["service.version"] = .string(Self.fallbackVersion) }
    if trimmed(text("service.instance.id")).isEmpty {
      found["service.instance.id"] = .string(
        instanceID(
          podUID: text(Spec.Attr.k8sPodUID), podName: text(Spec.Attr.k8sPodName),
          namespace: text(Spec.Attr.k8sNamespaceName)))
    }
    violations = policy.apply(to: &found)
    attributes = found
  }

  private static func checkIdentity(
    serviceName: String, environment: String, _ options: Libo11y.Options
  ) throws(Libo11yError) -> [String] {
    var violations: [String] = []
    if serviceName.isEmpty || serviceName == "unknown_service" || serviceName.hasPrefix("unknown_service:") {
      if options.requiresIdentity { throw .noServiceName }
      violations.append("identity_service_name")
    }
    let allowed = Set(SpecTables.environmentValues + options.additionalEnvironments)
    if environment.isEmpty {
      if options.requiresIdentity { throw .noEnvironment }
      violations.append("identity_environment")
    } else if !allowed.contains(environment) {
      if options.requiresIdentity { throw .invalidEnvironment(environment, allowed: allowed.sorted()) }
      violations.append("identity_environment_invalid")
    }
    return violations
  }

  /// Reads `key=value` pairs. A pair without `=` is left out, and a value with a bad escape is kept as it
  /// is, as in Go.
  static func parse(_ list: String, report: (String) -> Void) -> [String: AttributeValue] {
    var attributes: [String: AttributeValue] = [:]
    for pair in trimmed(list).split(separator: ",") {
      let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      guard parts.count == 2 else {
        report("OTEL_RESOURCE_ATTRIBUTES has an entry without '='")
        continue
      }
      let key = trimmed(String(parts[0]))
      if key.isEmpty { continue }
      if let value = trimmed(String(parts[1])).removingPercentEncoding {
        attributes[key] = .string(value)
      } else {
        report("OTEL_RESOURCE_ATTRIBUTES has a bad escape in the value of \(key)")
        attributes[key] = .string(String(parts[1]))
      }
    }
    return attributes
  }

  private static func detected() -> [String: AttributeValue] {
    var attributes: [String: AttributeValue] = [
      "telemetry.sdk.name": .string("libo11y"), "telemetry.sdk.language": .string("swift"),
      "telemetry.sdk.version": .string(libo11yVersion), Spec.Attr.processRuntimeName: .string("swift"),
    ]
    #if os(macOS) || os(Linux)
      // On iOS this is the name a person gave the device. Foundation's own host name can ask the network.
      var buffer = [CChar](repeating: 0, count: 256)
      if gethostname(&buffer, buffer.count - 1) == 0 {
        let name = String(decoding: buffer.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
        if !name.isEmpty { attributes[Spec.Attr.hostName] = .string(name) }
      }
    #endif
    #if os(Linux)
      for file in ["/proc/self/cgroup", "/proc/self/mountinfo"] {
        if let text = try? String(contentsOfFile: file, encoding: .utf8), let id = containerID(in: text) {
          attributes[Spec.Attr.containerID] = .string(id)
          break
        }
      }
    #endif
    return attributes
  }
}

/// `text` without white space at its ends, as every libo11y implementation trims it.
func trimmed(_ text: String) -> String { String(decoding: goTrimSpace(Array(text.utf8)), as: UTF8.self) }

/// The ID of the container in the text of `/proc/self/cgroup` or `/proc/self/mountinfo`: 64 hexadecimal
/// digits at the end of a control group, or after `containers/` in a mounted path. Other mounted paths have
/// the IDs of image layers.
func containerID(in text: String) -> String? {
  func isID(_ part: Substring) -> Bool {
    part.utf8.count == 64 && part.utf8.allSatisfy("0123456789abcdef".utf8.contains)
  }
  for line in text.split(separator: "\n") {
    let parts = line.split(whereSeparator: { $0 == "/" || $0 == " " })
    for (index, part) in parts.enumerated() where index > 0 && parts[index - 1].hasSuffix("containers") {
      if isID(part) { return String(part) }
    }
    // Such as `docker-<id>.scope` and `cri-containerd:<id>`.
    guard line.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false).count == 3, !line.contains(" "),
      let last = parts.last
    else {
      continue
    }
    let name = last.hasSuffix(".scope") ? last.dropLast(6) : last
    if let id = name.split(whereSeparator: { $0 == "-" || $0 == ":" }).last, isID(id) { return String(id) }
  }
  return nil
}

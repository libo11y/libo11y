import Foundation
@_exported import Libo11yPolicy
@_exported import Libo11ySpec

extension AppRegistry {
  /// Reads a registry file, such as `o11y-registry.yaml` in the app's bundle.
  public init(contentsOf file: URL) throws(AppRegistryError) {
    let data: Data
    do { data = try Data(contentsOf: file) } catch { throw .unreadable("\(file.path): \(error.localizedDescription)") }
    try self.init(yaml: data)
  }

  /// Reads a registry from YAML text.
  public init(yaml: String) throws(AppRegistryError) {
    try self.init(yaml: Array(yaml.utf8))
  }

  /// Reads a registry from the bytes of a YAML file, in UTF-8, or in UTF-16 with a byte order mark.
  ///
  /// The file is one YAML 1.1 document. Reading it gives the same result as in the other libo11y
  /// implementations.
  public init(yaml: some Sequence<UInt8>) throws(AppRegistryError) {
    let document: RegistryDocument
    do {
      document = try RegistryDecoder.decode(Array(yaml))
    } catch {
      throw .malformed(error.kind, line: error.line.map { $0 + 1 }, reason: error.reason)
    }
    try self.init(document)
  }
}

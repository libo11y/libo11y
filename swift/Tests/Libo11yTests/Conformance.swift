import Foundation

/// The repository's `conformance` directory, which every libo11y implementation is tested against.
enum Conformance {
  static let directory: URL = {
    // `swift-check.sh` sets this when it tests a copy of the package.
    if let path = ProcessInfo.processInfo.environment["LIBO11Y_CONFORMANCE_DIR"] {
      return URL(fileURLWithPath: path, isDirectory: true)
    }
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { root.deleteLastPathComponent() }
    return root.appendingPathComponent("conformance", isDirectory: true)
  }()

  static func data(_ path: String) throws -> Data {
    try Data(contentsOf: directory.appendingPathComponent(path))
  }

  static func vectors<Vectors: Decodable>(_ name: String, as _: Vectors.Type) throws -> Vectors {
    try JSONDecoder().decode(Vectors.self, from: data("vectors/\(name).json"))
  }
}

import Foundation
import Testing

@testable import Libo11y

private func configuration(
  _ signal: Signal, _ variables: [String: String], reports: Int = 0
) throws -> ExporterConfiguration {
  var reported: [String] = []
  let configuration = try ExporterConfiguration(
    signal, .init(uniqueKeysWithValues: variables.map { ("OTEL_EXPORTER_OTLP_" + $0, $1) })
  ) { reported.append($0) }
  #expect(reported.count == reports, "\(reported)")
  return configuration
}

private func configuration(_ variables: [String: String], reports: Int = 0) throws -> ExporterConfiguration {
  try configuration(.traces, variables, reports: reports)
}

private let certificate = """
  -----BEGIN CERTIFICATE-----
  MIIBdDCCARugAwIBAgIUNWrJ4h0UgfLGSBbERFfWP30A5DUwCgYIKoZIzj0EAwIw
  DzENMAsGA1UEAwwEdGVzdDAgFw0yNjEyMjcxODQwMDFaGA8yMTI2MTIwMzE4NDAw
  MVowDzENMAsGA1UEAwwEdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABEao
  o/I8fQmp8qbtXgkNZlhBl+HdpJMl2pRQCU6GhlHPO7EFHRW1l45aGvjcAEwPROXk
  8LM/J3OOLHOWIomJ0J6jUzBRMB0GA1UdDgQWBBROzY09+mH0/cHJSdYvLe3lga31
  6zAfBgNVHSMEGDAWgBROzY09+mH0/cHJSdYvLe3lga316zAPBgNVHRMBAf8EBTAD
  AQH/MAoGCCqGSM49BAMCA0cAMEQCIB48knYqnfZcv+tU3ptZfSEoACCDkfDo/UNF
  OCntIyrpAiAgOYej4KI6SZ3sNhabbjZ66eCr+AgboQv0SECb3a/r5Q==
  -----END CERTIFICATE-----

  """

private let key = """
  -----BEGIN PRIVATE KEY-----
  MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgYgCY2bQ4K9SHlY8Q
  zK2MUxXeZ9HEnvx/5+U5DQ9edQihRANCAASW2Hmg2tZvSU4hWCs5bsrtnPsNvMPI
  eNM+0yuax/oq6CM2jhk9GaAVgp/dO6A1v+FE7RAOrKPQPXTox4Cjm//z
  -----END PRIVATE KEY-----

  """

/// As `openssl ecparam -genkey` writes it, with the name of the curve before the key.
private let curveKey = """
  -----BEGIN EC PARAMETERS-----
  BggqhkjOPQMBBw==
  -----END EC PARAMETERS-----
  -----BEGIN EC PRIVATE KEY-----
  MHcCAQEEIJdbTaKu9QpeA8mnFCr69kxy/BgDUxgrY2m+MLQjEro6oAoGCCqGSM49
  AwEHoUQDQgAEaFxOtLAHuJqApP81qPv1dA+ryqP1PJlNtb0L7ekhCDI0OOMl9QIo
  fsD7eibHC52/HB2FejnJCYZzSD0utEbjeg==
  -----END EC PRIVATE KEY-----

  """

private let lockedKey = """
  -----BEGIN ENCRYPTED PRIVATE KEY-----
  MIH0MF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBA6kVf1/i0ai3Bpin40
  jb3hAgIIADAMBggqhkiG9w0CCQUAMB0GCWCGSAFlAwQBKgQQMhukzWs4GRLgJ2H0
  NP4aTQSBkFQr9PgzSzMzp26BiQLeAx9wEMmQ6kztQq7VlAjB9/GDjP9+n1VJIxvi
  SLOOqxzDx5zDXYKzoP3yJDpuVSQfJF7fCi0SK3rj8QSoSL67MXDpVusTU9K2KU6O
  xTn6W8Y0khCCXfBSSu1NiXnWM1s/t5EJeHDmBLy8MFyvbbgw0io8ifUR+gQqAv6Y
  DXvnGJjtaQ==
  -----END ENCRYPTED PRIVATE KEY-----

  """

@Suite struct ExporterConfigurationTests {
  @Test(arguments: Signal.allCases) func defaults(_ signal: Signal) throws {
    let found = try configuration(signal, [:])
    var want = ExporterConfiguration(url: "http://localhost:4318/v1/\(signal.rawValue)")
    want.timeout = 10_000_000_000
    #expect(found == want && found.compresses && found.headers.isEmpty)
  }

  @Test(arguments: [
    ("https://c.example", "https://c.example/v1/traces"), ("http://c:4318/", "http://c:4318/v1/traces"),
    ("HTTPS://C.example/otlp", "https://C.example/otlp/v1/traces"), (" http://c/a/ ", "http://c/a/v1/traces"),
    ("https://c/x?key=a%20b&n=é#top", "https://c/x/v1/traces?key=a%20b&n=%C3%A9"),
    ("http://[::1]:4318", "http://[::1]:4318/v1/traces"), ("https://c/a b", "https://c/a%20b/v1/traces"),
  ])
  func joinsThePath(_ endpoint: String, _ want: String) throws {
    #expect(try configuration(["ENDPOINT": endpoint]).url == want)
  }

  @Test func aSignalHasItsOwnEndpoint() throws {
    let variables = ["ENDPOINT": "http://a", "TRACES_ENDPOINT": "https://b/spans?k=1", "LOGS_ENDPOINT": "http://d"]
    #expect(try configuration(.traces, variables).url == "https://b/spans?k=1")
    #expect(try configuration(.logs, variables).url == "http://d/")
    #expect(try configuration(.metrics, variables).url == "http://a/v1/metrics")
  }

  @Test(arguments: [
    "collector:4318", "ftp://c", "grpc://c", "http://", "http:///v1", "http://c:0", "http://c:65536", "http://c:x",
    "http://ü.example", "http://a<b>c:4318", "http://a\"b", "http://a]b", "http://c/%zz", "unix:///run/c", "localhost",
  ])
  func refusesWhatIsNoCollector(_ endpoint: String) {
    let error = #expect(throws: Libo11yError.self) { try configuration(["ENDPOINT": endpoint]) }
    #expect(
      error == .invalidEndpoint(variable: "OTEL_EXPORTER_OTLP_ENDPOINT", endpoint: sanitizedEndpoint(endpoint)))
  }

  @Test func neverShowsAPassword() throws {
    let error = #expect(throws: Libo11yError.self) {
      try configuration(["TRACES_ENDPOINT": "ftp://me:secret@c/x?token=secret"])
    }
    #expect(error?.description.contains("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") == true)
    #expect(error?.description.contains("secret") == false)
    #expect(try configuration(["ENDPOINT": "http://me:secret@c"], reports: 1).url == "http://c/v1/traces")
  }

  @Test func readsHeaders() throws {
    let headers = try configuration([
      "HEADERS": "api-key=a%20b=c , X=1,x= 2 ,,empty=", "LOGS_HEADERS": "l=1",
    ]).headers
    #expect(
      headers == [
        .init(name: "api-key", value: "a b=c"), .init(name: "x", value: "2"), .init(name: "empty", value: ""),
      ])
    #expect(try configuration(.logs, ["HEADERS": "a=1", "LOGS_HEADERS": "l=1"]).headers.map(\.name) == ["l"])
  }

  @Test(arguments: [
    "novalue", "=1", "a b=1", "é=1", "a:b=1", "k=a%0D%0AX: 1", "k=%00", "k=%zz", "k=é", "Content-Type=x",
    "user-agent=x", "HOST=x", "Transfer-Encoding=chunked", "k=%7F", "accept-encoding=br",
  ])
  func leavesOutWhatIsNoHeader(_ list: String) throws {
    #expect(try configuration(["HEADERS": list], reports: 1).headers.isEmpty)
  }

  @Test func aReportHasNoSecret() throws {
    var reported: [String] = []
    _ = try ExporterConfiguration(.logs, ["OTEL_EXPORTER_OTLP_HEADERS": "k=secret%zz,secret"]) { reported.append($0) }
    #expect(reported.count == 2 && !reported.contains { $0.contains("secret") }, "\(reported)")
  }

  @Test func readsCompressionAndTimeout() throws {
    #expect(try !configuration(["COMPRESSION": "none"]).compresses)
    #expect(try configuration(["COMPRESSION": "none", "TRACES_COMPRESSION": "gzip"]).compresses)
    #expect(try configuration(["COMPRESSION": "zstd"], reports: 1).compresses)
    #expect(try configuration(["TIMEOUT": "1500"]).timeout == 1_500_000_000)
    #expect(try configuration(["TIMEOUT": "\(Int.max)"]).timeout == UInt64(Int32.max) * 1_000_000)
    for bad in ["0", "-1", "1.5", "10s"] {
      #expect(try configuration(["TIMEOUT": bad], reports: 1).timeout == 10_000_000_000)
    }
  }

  @Test(arguments: ["grpc", "http/json", "HTTP/PROTOBUF"]) func onlyKnowsProtobuf(_ name: String) throws {
    #expect(throws: Libo11yError.unsupportedProtocol(variable: "OTEL_EXPORTER_OTLP_PROTOCOL", name: name)) {
      try configuration(["PROTOCOL": name])
    }
    #expect(throws: Never.self) { try configuration(["PROTOCOL": name, "TRACES_PROTOCOL": "http/protobuf"]) }
  }

  @Test func checksCertificates() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let (good, bad) = (directory.appendingPathComponent("a.pem").path, directory.appendingPathComponent("b.pem").path)
    try Data(("# mine\n" + certificate).utf8).write(to: URL(fileURLWithPath: good))
    // Only a whole certificate or key counts, and not the line above it.
    let broken = "-----BEGIN CERTIFICATE-----\nnot a cert\n-----END CERTIFICATE-----\n"
    try Data(broken.utf8).write(to: URL(fileURLWithPath: bad))
    let other = "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n"
    // A sequence of DER that is no certificate.
    let sequence = "-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----\n"
    let first = certificate.split(separator: "\n").prefix(2).joined(separator: "\n")
    let commented = first + "\nnot: this\n" + certificate.split(separator: "\n").dropFirst(2).joined(separator: "\n")
    for text in [
      "nothing", "", other, sequence, commented, certificate + sequence, certificate + broken,
      String(certificate.dropLast(40)),
      key,
    ] {
      let path = directory.appendingPathComponent("c.pem").path
      try Data(text.utf8).write(to: URL(fileURLWithPath: path))
      #expect(throws: Libo11yError.invalidCertificate(variable: "OTEL_EXPORTER_OTLP_CERTIFICATE", path: path)) {
        try configuration(["ENDPOINT": "https://c", "CERTIFICATE": path])
      }
    }
    let (goodKey, locked) = (
      directory.appendingPathComponent("k.pem").path, directory.appendingPathComponent("l.pem").path
    )
    try Data(key.utf8).write(to: URL(fileURLWithPath: goodKey))
    try Data(lockedKey.utf8).write(to: URL(fileURLWithPath: locked))
    let secure = ["ENDPOINT": "https://c"]
    func with(_ more: [String: String]) -> [String: String] { secure.merging(more) { $1 } }

    #expect(try configuration(with(["CERTIFICATE": good])).certificateAuthority == good)
    for path in [bad, directory.path, directory.path + "/none"] {
      #expect(throws: Libo11yError.invalidCertificate(variable: "OTEL_EXPORTER_OTLP_CERTIFICATE", path: path)) {
        try configuration(with(["CERTIFICATE": path]))
      }
      #expect(try configuration(["CERTIFICATE": path]).certificateAuthority == nil, "without TLS nobody reads it")
    }
    let half = "OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY"
    #expect(throws: Libo11yError.incompleteClientCertificate(variable: half)) {
      try configuration(with(["TRACES_CLIENT_KEY": good, "CLIENT_CERTIFICATE": good, "CLIENT_KEY": good]))
    }
    let both = with(["CLIENT_CERTIFICATE": good, "CLIENT_KEY": goodKey])
    #if canImport(Darwin)
      let variable = "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE"
      #expect(throws: Libo11yError.unsupportedClientCertificate(variable: variable)) { try configuration(both) }
    #else
      #expect(try configuration(both).clientCertificate == .init(certificate: good, key: goodKey))
      let curve = directory.appendingPathComponent("ec.pem").path
      try Data((curveKey + certificate).utf8).write(to: URL(fileURLWithPath: curve))
      let one = with(["CLIENT_CERTIFICATE": curve, "CLIENT_KEY": curve, "CERTIFICATE": curve])
      #expect(try configuration(one).clientCertificate == .init(certificate: curve, key: curve))
      // OpenSSL takes the first key.
      let two = directory.appendingPathComponent("two.pem").path
      try Data((lockedKey + key).utf8).write(to: URL(fileURLWithPath: two))
      for path in [bad, good, locked, two] {
        #expect(throws: Libo11yError.invalidCertificate(variable: "OTEL_EXPORTER_OTLP_CLIENT_KEY", path: path)) {
          try configuration(both.merging(["CLIENT_KEY": path]) { $1 })
        }
      }
    #endif
  }
}

@Suite struct ProxyTests {
  private func proxy(_ endpoint: String, _ variables: [String: String]) throws -> String? {
    var variables = variables
    variables["OTEL_EXPORTER_OTLP_ENDPOINT"] = endpoint
    return try ExporterConfiguration(.traces, variables) { _ in }.proxy
  }

  @Test func choosesTheProxyOfTheScheme() throws {
    let variables = ["HTTP_PROXY": "http://plain:1", "https_proxy": "secure:2", "ALL_PROXY": "x"]
    #expect(try proxy("http://c.example", variables) == "http://plain:1")
    #expect(try proxy("https://c.example", variables) == "secure:2")
    #expect(try proxy("https://c.example", ["HTTP_PROXY": "x"]) == nil)
    let fromRequest = variables.merging(["REQUEST_METHOD": "GET"]) { $1 }
    #expect(try proxy("http://c.example", fromRequest) == nil && proxy("https://c.example", fromRequest) == "secure:2")
  }

  @Test(arguments: [
    ("localhost", ""), ("127.0.0.1", ""), ("127.9.9.9:1", ""), ("[::1]", ""), ("[::ffff:127.0.0.1]", ""),
    ("c.example", "*"), ("c.example", "a, C.Example"), ("a.c.example", "c.example"), ("a.c.example", ".c.example"),
    ("a.c.example", "*.c.example"), ("c.example:4318", "c.example:4318"), ("c.example", "c.example:80"),
    ("10.1.2.3", "10.0.0.0/8"), ("10.1.2.3", "10.1.2.3"), ("10.1.2.3:9", "10.1.2.3:9"), ("[fd00::1]", "fd00::/8"),
    ("[fd00::1]", "fd00::1"), ("[fd00::1]:9", "[fd00::1]:9"), ("[fd00::1]", "[fd00::1]"), ("10.1.2.3", "0.0.0.0/0"),
  ])
  func leavesOut(_ host: String, _ list: String) throws {
    #expect(try proxy("http://" + host, ["http_proxy": "p", "no_proxy": list]) == nil)
  }

  @Test(arguments: [
    ("c.example", ""), ("c.example", ".c.example"), ("xc.example", "c.example"), ("c.example", "c.example:4318"),
    ("11.1.2.3", "10.0.0.0/8"), ("10.1.2.3", "10.1.2.0/33"), ("10.1.2.3", "10.1.2.0/x"), ("[fd00::1]", "10.0.0.0/8"),
    ("10.128.0.1", "10.0.0.0/9"), ("[fd00::1]:9", "[fd00::1]x9"),
  ])
  func keeps(_ host: String, _ list: String) throws {
    #expect(try proxy("http://" + host, ["HTTP_PROXY": "p", "NO_PROXY": list]) == "p")
  }
}

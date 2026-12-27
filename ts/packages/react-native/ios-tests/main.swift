import Foundation
import MetricKit

// Tests Libo11yDiagnostics, the iOS module's report store, as a macOS program: MetricKit's diagnostic
// types exist there too, and the store has no UIKit. scripts/rn-ios-store-test.sh compiles this with the
// module's own sources and points the home directory at a temporary one. The payloads are test doubles,
// because MetricKit delivers nothing on demand.

final class Metadata: MXMetaData {
  private let fakePid: Int
  init(pid: Int) {
    fakePid = pid
    super.init()
  }
  required init?(coder: NSCoder) { fatalError("not coded") }
  override var applicationBuildVersion: String { "1" }
  override var osVersion: String { "test" }
  override func jsonRepresentation() -> Data { Data(#"{"pid":\#(fakePid)}"#.utf8) }
}

final class Tree: MXCallStackTree {
  override func jsonRepresentation() -> Data { Data(#"{"callStacks":[]}"#.utf8) }
}

final class Crash: MXCrashDiagnostic {
  private let fakePid: Int
  init(pid: Int) {
    fakePid = pid
    super.init()
  }
  required init?(coder: NSCoder) { fatalError("not coded") }
  override var metaData: MXMetaData { Metadata(pid: fakePid) }
  override var applicationVersion: String { "1.0" }
  override var callStackTree: MXCallStackTree { Tree() }
  override var exceptionType: NSNumber? { 1 }
  override var exceptionCode: NSNumber? { nil }
  override var signal: NSNumber? { 11 }
  override var terminationReason: String? { nil }
  override var exceptionReason: MXCrashDiagnosticObjectiveCExceptionReason? { nil }
  override func jsonRepresentation() -> Data { Data(#"{"crash":\#(fakePid)}"#.utf8) }
}

final class Payload: MXDiagnosticPayload {
  private let crash: Crash
  private let begin: Date
  init(pid: Int, begin: Date) {
    crash = Crash(pid: pid)
    self.begin = begin
    super.init()
  }
  required init?(coder: NSCoder) { fatalError("not coded") }
  override var timeStampBegin: Date { begin }
  override var timeStampEnd: Date { begin.addingTimeInterval(1) }
  override var crashDiagnostics: [MXCrashDiagnostic]? { [crash] }
  override var hangDiagnostics: [MXHangDiagnostic]? { nil }
}

/// Stands in for MetricKit: it holds what it delivered earlier and counts who subscribed and read it.
final class FakeSource: Libo11yDiagnosticsSource {
  var past: [MXDiagnosticPayload] = []
  private(set) var subscribed = 0
  private(set) var reads = 0
  func add(_ subscriber: MXMetricManagerSubscriber) { subscribed += 1 }
  var pastDiagnosticPayloads: [MXDiagnosticPayload] {
    reads += 1
    return past
  }
}

let fm = FileManager.default
let root = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
  .appendingPathComponent("libo11y", isDirectory: true)
precondition(root.path.contains("libo11y-store-test"), "refusing to run outside a temporary home: \(root.path)")

var failures = 0
func check(_ ok: Bool, _ what: String, line: Int = #line) {
  if !ok {
    failures += 1
    print("FAIL main.swift:\(line): \(what)")
  }
}
func test(_ name: String, _ body: () throws -> Void) {
  try? fm.removeItem(at: root)
  let before = failures
  do { try body() } catch {
    failures += 1
    print("FAIL \(name): \(error)")
  }
  print("\(failures == before ? "ok  " : "FAIL") \(name)")
}
func reportsOnDisk() -> Int {
  ((try? fm.contentsOfDirectory(atPath: root.appendingPathComponent("diagnostics").path)) ?? []).count
}
/// Every file under the store with its bytes, so a test can say nothing changed.
func snapshot() -> [String: Data] {
  var out: [String: Data] = [:]
  for case let path as String in fm.enumerator(atPath: root.path) ?? .init() {
    if let data = fm.contents(atPath: root.appendingPathComponent(path).path) { out[path] = data }
  }
  return out
}
/// A launch that recorded under consent, wrote context and then crashed. Returns its crash's payload.
func consentedLaunchThatCrashes() throws -> Payload {
  let first = Libo11yDiagnostics(source: FakeSource())
  try first.setRecording(true)
  check(first.recordContext(#"{"at":\#(Date().timeIntervalSince1970 * 1000)}"#), "the first launch keeps context")
  first.settle()
  return Payload(pid: Libo11yProcess.pid, begin: Date().addingTimeInterval(0.01))
}

test("a launch whose consent is pending keeps no report of an earlier launch") {
  let crash = try consentedLaunchThatCrashes()
  let before = snapshot()
  let source = FakeSource()
  source.past = [crash]
  let next = Libo11yDiagnostics(source: source)
  next.settle()
  check(source.subscribed == 0, "it does not subscribe to MetricKit")
  check(source.reads == 0, "it does not read MetricKit's earlier payloads")
  next.didReceive([crash])
  next.settle()
  check(reportsOnDisk() == 0, "it writes no report")
  check(snapshot() == before, "it changes no file")
}

test("a grant keeps the report of an earlier launch, once") {
  let crash = try consentedLaunchThatCrashes()
  let source = FakeSource()
  source.past = [crash]
  let next = Libo11yDiagnostics(source: source)
  try next.setRecording(true)
  next.settle()
  check(source.subscribed == 1, "it subscribes at the grant")
  check(reportsOnDisk() == 1, "it keeps the report")
  next.didReceive([crash])
  try next.setRecording(true)
  next.settle()
  check(source.subscribed == 1, "it subscribes once")
  check(reportsOnDisk() == 1, "the same report is kept once")
}

test("a revoke deletes everything and later reports are dropped until a new grant") {
  let crash = try consentedLaunchThatCrashes()
  let source = FakeSource()
  source.past = [crash]
  let next = Libo11yDiagnostics(source: source)
  try next.setRecording(true)
  next.settle()
  try next.setRecording(false)
  next.didReceive([crash])
  next.settle()
  check(snapshot().isEmpty, "no file is left: \(snapshot().keys.sorted())")
  try next.setRecording(true)
  next.settle()
  check(source.subscribed == 1, "a second grant does not subscribe again")
  check(reportsOnDisk() == 0, "a report from before the new grant is not kept")
}

test("a start with consent denied deletes what an earlier launch left") {
  let crash = try consentedLaunchThatCrashes()
  let source = FakeSource()
  source.past = [crash]
  let next = Libo11yDiagnostics(source: source)
  try next.setRecording(false)
  next.settle()
  check(source.subscribed == 0, "it never subscribes")
  check(snapshot().isEmpty, "no file is left: \(snapshot().keys.sorted())")
}

print(failures == 0 ? "all store tests passed" : "\(failures) failed")
exit(failures == 0 ? 0 : 1)

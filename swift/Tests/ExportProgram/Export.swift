// The program of scripts/swift-export_test.sh. It is no target of the package: scripts/swift-check.sh puts it into
// a package that depends on libo11y, so it uses only what an application can.

import Foundation
import Libo11y

func runExport(_ mode: String) async throws {
  // Such as those of a server framework.
  Thread { while true { sleep(1) } }.start()

  var options = Libo11y.Options(serviceName: "app", deploymentEnvironment: .test)
  options.writesLogsToConsole = mode == "console"
  options.errorHandler = { error in FileHandle.standardError.write(Data("error: \(error)\n".utf8)) }
  let telemetry: Telemetry
  do { telemetry = try Libo11y.setup(options) } catch {
    print("setup: \(error)")
    return
  }

  func text(_ count: Int) -> String {
    String(decoding: (0..<count).map { _ in UInt8.random(in: 0x21...0x7E) }, as: UTF8.self)
  }
  let attributes: [String: AttributeValue] = mode == "big" ? ["text": .string(text(500_000))] : [:]
  for _ in 0..<10 { telemetry.startSpan("s", attributes: attributes).end() }
  telemetry.counter("c").add(1)
  switch mode {
  case "console":
    // More than a pipe holds, and less than libo11y keeps for a slow reader.
    for number in 0..<300 {
      telemetry.event("line", attributes: ["number": .int(number), "text": .string(text(1000))])
    }
    await telemetry.shutdown()
    exit(0)
  case "exit":
    // The process ends while a request is on its way, also in the middle of a handshake.
    Thread { telemetry.forceFlushAndWait() }.start()
    usleep(.random(in: 0...30_000))
    exit(0)
  case "drop":
    Thread { telemetry.forceFlushAndWait() }.start()
    usleep(.random(in: 0...30_000))
    print("report: \(await telemetry.shutdown(timeout: .milliseconds(1)).isComplete)")
    exit(0)
  case "signal":
    print("ready")
    fflush(nil)
    print("report: \(await telemetry.shutdownOnSignals())")
  #if os(Linux)
    case "forksignal":
      let waiting = Task { await telemetry.shutdownOnSignals() }
      usleep(500_000)
      let child = fork()
      if child == 0 {
        // It has the handler of its parent, and must still end. The threads of Dispatch block signals, and a child
        // begins like the thread that made it.
        var signals = sigset_t()
        sigfillset(&signals)
        pthread_sigmask(SIG_UNBLOCK, &signals, nil)
        raise(SIGTERM)
        exit(7)
      }
      var status: Int32 = 0
      waitpid(child, &status, 0)
      print("child: \(status & 0x7F)")
      kill(getpid(), SIGTERM)
      print("report: \(await waiting.value)")
    case "fork":
      telemetry.forceFlushAndWaitInThread()
      let child = fork()
      if child == 0 { exit(0) }
      let start = Date()
      var status: Int32 = 0
      waitpid(child, &status, 0)
      print("child: \(status) \(Date().timeIntervalSince(start) < 1 ? "at once" : "late")")
      print("report: \(await telemetry.shutdown())")
  #endif
  default: print("report: \(await telemetry.shutdown(timeout: .seconds(mode == "short" ? 1 : 10)))")
  }
}

extension Telemetry {
  /// The waiting form is not for asynchronous code.
  fileprivate func forceFlushAndWaitInThread() {
    let isDone = DispatchSemaphore(value: 0)
    Thread {
      self.forceFlushAndWait()
      isDone.signal()
    }.start()
    isDone.wait()
  }
}

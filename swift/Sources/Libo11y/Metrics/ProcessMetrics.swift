#if os(macOS) || os(Linux)
  import Foundation

  extension Telemetry {
    /// Measures this process, with the names of OpenTelemetry's conventions.
    func observeProcess() {
      observableCounter(
        "process.cpu.time", of: Double.self, unit: "s",
        description: "Total CPU seconds broken down by different states."
      ) { observer in
        guard let (user, system) = ProcessReading.processorTime() else { return }
        observer.observe(user, attributes: ["cpu.mode": "user"])
        observer.observe(system, attributes: ["cpu.mode": "system"])
      }
      let levels: [(String, String, String, @Sendable () -> Int?)] = [
        ("memory.usage", "By", "The amount of physical memory in use.", { ProcessReading.current()?.memory }),
        (
          "memory.virtual", "By", "The amount of committed virtual memory.", { ProcessReading.current()?.virtualMemory }
        ),
        ("thread.count", "{thread}", "Process threads count.", { ProcessReading.current()?.threads }),
        (
          "unix.file_descriptor.count", "{file_descriptor}", "Number of file descriptors in use by the process.",
          ProcessReading.fileDescriptors
        ),
      ]
      for (name, unit, description, read) in levels {
        observableUpDownCounter("process.\(name)", unit: unit, description: description) { observer in
          if let value = read() { observer.observe(value) }
        }
      }
    }
  }

  /// What the system says about this process. A part that it does not tell is not measured.
  private struct ProcessReading {
    let memory: Int
    let virtualMemory: Int
    let threads: Int

    /// The seconds that its threads have run, in its own code and in the system's.
    static func processorTime() -> (user: Double, system: Double)? {
      var usage = rusage()
      #if os(Linux)
        let process = __rusage_who_t(RUSAGE_SELF.rawValue)
      #else
        let process = RUSAGE_SELF
      #endif
      guard getrusage(process, &usage) == 0 else { return nil }
      func seconds(_ time: timeval) -> Double { Double(time.tv_sec) + Double(time.tv_usec) / 1e6 }
      return (seconds(usage.ru_utime), seconds(usage.ru_stime))
    }

    #if os(Linux)
      static func current() -> Self? {
        guard let status = try? String(contentsOfFile: "/proc/self/status", encoding: .utf8) else { return nil }
        /// The number after `name`, such as in `VmRSS:     4096 kB`.
        func number(_ name: String) -> Int? {
          status.split(separator: "\n").first { $0.hasPrefix(name + ":") }?
            .split { $0 == " " || $0 == "\t" }.dropFirst().first.flatMap { Int($0) }
        }
        guard let memory = number("VmRSS"), let virtualMemory = number("VmSize"), let threads = number("Threads")
        else { return nil }
        return Self(memory: memory * 1024, virtualMemory: virtualMemory * 1024, threads: threads)
      }

      static func fileDescriptors() -> Int? {
        // Reading the directory takes one itself.
        (try? FileManager.default.contentsOfDirectory(atPath: "/proc/self/fd")).map { max($0.count - 1, 0) }
      }
    #else
      static func current() -> Self? {
        var info = proc_taskinfo()
        let size = Int32(MemoryLayout<proc_taskinfo>.size)
        guard proc_pidinfo(getpid(), PROC_PIDTASKINFO, 0, &info, size) == size else { return nil }
        return Self(
          memory: Int(clamping: info.pti_resident_size), virtualMemory: Int(clamping: info.pti_virtual_size),
          threads: Int(info.pti_threadnum))
      }

      static func fileDescriptors() -> Int? {
        // Without a buffer the system only says how much it could need.
        let size = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, nil, 0)
        guard size > 0 else { return nil }
        let entry = MemoryLayout<proc_fdinfo>.stride
        var entries = [proc_fdinfo](repeating: proc_fdinfo(), count: Int(size) / entry)
        let used = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, &entries, Int32(entries.count * entry))
        return used > 0 ? Int(used) / entry : nil
      }
    #endif
  }
#endif

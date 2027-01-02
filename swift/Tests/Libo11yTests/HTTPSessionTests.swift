#if canImport(Darwin)
  import Foundation
  import Libo11yHTTP
  import Libo11yTesting
  import Testing

  private struct Redirect: HTTPClientDelegate {
    let destination: URL
    let telemetry: Telemetry
    let metrics: Lock<[Int]>

    func redirect(_ request: URLRequest, after response: HTTPURLResponse) -> URLRequest? {
      telemetry.event("redirect")
      var result = request
      result.url = destination
      result.setValue("changed", forHTTPHeaderField: "bAggage")
      result.setValue("changed", forHTTPHeaderField: "traceparent")
      result.setValue("kept", forHTTPHeaderField: "x-delegate")
      return result
    }

    func didCollect(_ result: URLSessionTaskMetrics, for request: URLRequest) {
      telemetry.event("metrics")
      metrics.withLock { $0.append(result.redirectCount) }
    }
  }

  @Suite struct HTTPSessionTests {
    @Test func checksBothDestinationsAndStopsOnlyInstrumentation() async throws {
      let second = try TestServer { _, _ in [.send(TestServer.reply(200, "yes"))] }
      defer { second.stop() }
      let first = try TestServer { i, _ in
        if i == 0 { return [.send(TestServer.reply(302, headers: "Location: /next\r\n"))] }
        return [.send(TestServer.reply(200, "still here"))]
      }
      defer { first.stop() }
      let destination = try #require(URL(string: second.url))
      let start = try #require(URL(string: first.url))
      let r = try Recorder()
      let delegate = Redirect(destination: destination, telemetry: r.telemetry, metrics: Lock([]))
      let configuration = URLSessionConfiguration.ephemeral
      configuration.httpAdditionalHeaders = ["TRACEPARENT": "configured", "Tracestate": "old=x", "x-config": "kept"]
      let client = try r.telemetry.httpClient(
        configuration: configuration, delegate: delegate,
        propagate: { $0.port == start.port })
      defer { client.invalidate() }
      var request = URLRequest(url: start)
      request.setValue("stale", forHTTPHeaderField: "traceparent")
      request.setValue("stale=x", forHTTPHeaderField: "baggage")
      let (data, _) = try await client.data(for: request)
      #expect(data == Data("yes".utf8))
      let a = try #require(first.requests.first)
      let b = try #require(second.requests.first)
      let span = try #require(r.spans.first)
      #expect(a.header("traceparent")?.contains(span.context.spanID.description) == true)
      #expect(a.header("baggage") == nil && a.header("tracestate") == nil)
      #expect(b.header("traceparent") == nil && b.header("baggage") == nil && b.header("tracestate") == nil)
      #expect(b.header("x-delegate") == "kept" && b.header("x-config") == "kept")
      #expect(configuration.httpAdditionalHeaders?["TRACEPARENT"] as? String == "configured")
      #expect(delegate.metrics.withLock { $0 } == [1])
      #expect(r.logs.compactMap(\.spanContext) == [span.context, span.context])
      #expect(await r.telemetry.shutdown().isComplete)
      let (after, _) = try await client.data(for: request)
      #expect(after == Data("still here".utf8))
      let last = try #require(first.requests.last)
      #expect(last.header("traceparent") == nil && last.header("baggage") == nil && last.header("tracestate") == nil)
      #expect(last.header("x-config") == "kept" && r.spans.count == 1)
      #expect(request.value(forHTTPHeaderField: "traceparent") == "stale")
      client.invalidate()
      await #expect(throws: HTTPSession.Failure.invalidated) { _ = try await client.data(for: request) }
    }

    @Test(arguments: [false, true]) func onlyCallerCancellationSuppressesHTTPFailure(_ invalidate: Bool) async throws {
      let server = try TestServer { _, _ in [.hang] }
      defer { server.stop() }
      let r = try Recorder()
      let client = try r.telemetry.httpClient()
      defer { client.invalidate() }
      let url = try #require(URL(string: server.url))
      let task = Task { try await client.data(for: URLRequest(url: url)) }
      try await eventually { !server.requests.isEmpty }
      if invalidate { client.invalidate() } else { task.cancel() }
      do {
        _ = try await task.value
        Issue.record("Expected the in-flight request to be cancelled")
      } catch let error as URLError {
        #expect(error.code == .cancelled)
      }
      let span = try #require(r.spans.first)
      #expect(span.status == (invalidate ? .error() : .unset))
      #expect((span.attributes["error.type"] != nil) == invalidate)
      let duration = try #require(r.collect().first { $0.name == "http.client.request.duration" })
      guard case .histogram(_, let points) = duration.content else { Issue.record("Expected a histogram"); return }
      let point = try #require(points.first)
      #expect(point.attributes["error.type"] == span.attributes["error.type"])
    }

    @Test func uploadDownloadAndCancellation() async throws {
      let server = try TestServer { _, _ in [.send(TestServer.reply(200, "result"))] }
      defer { server.stop() }
      let r = try Recorder()
      let client = try r.telemetry.httpClient()
      defer { client.invalidate() }
      let url = try #require(URL(string: server.url))
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      let (data, _) = try await client.upload(for: request, from: Data("input".utf8))
      #expect(data == Data("result".utf8) && server.requests.first?.body == Array("input".utf8))
      let (file, _) = try await client.download(for: URLRequest(url: url))
      defer { try? FileManager.default.removeItem(at: file) }
      #expect(try Data(contentsOf: file) == Data("result".utf8))
      #expect(r.spans.count == 2 && server.requests.count == 2)
      let task = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        return try await client.data(for: URLRequest(url: url))
      }
      await #expect(throws: CancellationError.self) { _ = try await task.value }
      #expect(server.requests.count == 2)
    }

    #if os(macOS) || os(iOS)
      @Test func rejectsBackgroundConfigurations() throws {
        let recorder = try Recorder()
        let background = URLSessionConfiguration.background(withIdentifier: "ing.o11y.session.test")
        #expect(throws: HTTPSession.Failure.backgroundConfiguration) {
          _ = try recorder.telemetry.httpClient(configuration: background)
        }
      }
    #endif
  }
#endif

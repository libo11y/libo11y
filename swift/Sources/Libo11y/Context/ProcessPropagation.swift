import Foundation

extension Telemetry {
  /// Replaces inherited trace fields. Baggage is never injected into a child process's environment.
  public func childEnvironment(_ environment: [String: String] = [:]) -> [String: String] {
    var result = environment
    result["TRACEPARENT"] = nil
    result["TRACESTATE"] = nil
    if isRunning, let context = propagation.spanContext, !context.provenance.isRetired {
      result["TRACEPARENT"] = TraceContextPropagator.traceparent(of: context)
      result["TRACESTATE"] = context.traceState.description
    }
    return result
  }

  /// Adoption is explicit. Setup never makes an ambient TRACEPARENT the parent of every trace.
  public static func processPropagation(_ environment: [String: String] = ProcessInfo.processInfo.environment)
    -> Propagation
  {
    var value = Propagation()
    TraceContextPropagator().extract({ environment[$0.uppercased()].map { [$0] } ?? [] }, into: &value)
    return value
  }

  package var propagationFields: Set<String> {
    Set(propagators.fields.map { $0.lowercased() }).union(["traceparent", "tracestate", "baggage"])
  }

  package func removingPropagation(_ fields: [String: String]) -> [String: String] {
    let ignored = propagationFields
    return fields.filter { !ignored.contains($0.key.lowercased()) }
  }

  /// Returns a frame with this handle's propagation in place of any old fields.
  public func injectingFrame(_ fields: [String: String] = [:]) -> [String: String] {
    let clean = removingPropagation(fields)
    let request = RequestContext(self)
    guard request.isActive else { return clean }
    return request.withContext {
      let retired = request.hasRetiredBaggage
      var frame = clean
      inject { frame[$0] = $1 }
      // A foreign grant can end during the filter or a custom propagator.
      // Rebuild from scratch so only the independent trace survives.
      if !retired && request.hasRetiredBaggage && request.isActive {
        frame = clean
        inject { frame[$0] = $1 }
      }
      return request.isActive ? frame : clean
    }
  }

  public func extractFrame(_ fields: [String: String]) -> Propagation {
    extract { name in fields.compactMap { $0.key.lowercased() == name.lowercased() ? $0.value : nil } }
  }
}

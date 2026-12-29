import Libo11yPolicy
import Libo11ySpec

extension Telemetry {
  /// Makes a counter, for a number that only grows, such as orders or bytes.
  ///
  /// ```swift
  /// let orders = telemetry.counter("shop.orders", unit: "{order}", description: "Orders that were placed.")
  /// orders.add(1, attributes: ["payment.method": "card"])
  /// ```
  ///
  /// An instrument is cheap to keep and to copy. Making it again gives the same one. `unit` is a UCUM unit, such as
  /// `s`, `By` or `{order}`, and does not belong in the name.
  ///
  /// Every set of attributes makes a time series of its own, so give a counter only attributes with few values, and
  /// never an identifier. After 2,000 sets, new ones share the series `otel.metric.overflow=true`.
  ///
  /// The type of the numbers is `Int`, or the one that `of` names.
  public func counter<Value: MetricNumber>(
    _ name: String, of: Value.Type = Int.self, unit: String = "", description: String = ""
  ) -> Counter<Value> {
    Counter(telemetry: self, instrument: instrument(.counter, name, Value.self, unit, description))
  }

  /// Makes a counter that can go down too, for a number of things that come and go, such as open connections.
  public func upDownCounter<Value: MetricNumber>(
    _ name: String, of: Value.Type = Int.self, unit: String = "", description: String = ""
  ) -> UpDownCounter<Value> {
    UpDownCounter(telemetry: self, instrument: instrument(.upDownCounter, name, Value.self, unit, description))
  }

  /// Makes a histogram, for how values are spread, such as durations.
  ///
  /// `buckets` are the upper bounds of all buckets but the last, in rising order. The usual ones, from 5 to 10,000, fit
  /// milliseconds. For seconds give your own. A ``MetricView`` wins over them.
  public func histogram<Value: MetricNumber>(
    _ name: String, of: Value.Type = Double.self, unit: String = "", description: String = "", buckets: [Double]? = nil
  ) -> Histogram<Value> {
    Histogram(
      telemetry: self, instrument: instrument(.histogram, name, Value.self, unit, description, buckets: buckets))
  }

  /// Makes a gauge, for a value that is measured now and then and that makes no sense as a sum, such as a temperature.
  public func gauge<Value: MetricNumber>(
    _ name: String, of: Value.Type = Int.self, unit: String = "", description: String = ""
  ) -> Gauge<Value> {
    Gauge(telemetry: self, instrument: instrument(.gauge, name, Value.self, unit, description))
  }

  /// Reports a total that something else counts, each time metrics are collected.
  ///
  /// ```swift
  /// telemetry.observableCounter("cache.hits", unit: "{hit}") { observer in
  ///   observer.observe(cache.hits, attributes: ["cache.name": "carts"])
  /// }
  /// ```
  ///
  /// `callback` reports the whole total and not the change. It runs on a queue of its own, about once a minute and in
  /// each flush. It must return soon: a collection goes on without one that takes longer than 2 seconds. It lives until
  /// the shutdown, or until you cancel what this returns. Until then it keeps what it holds, so let it hold the handle
  /// or an instrument only when you shut the handle down.
  @discardableResult
  public func observableCounter(
    _ name: String, unit: String = "", description: String = "", callback: @escaping @Sendable (Observer<Int>) -> Void
  ) -> ObservableRegistration {
    observableCounter(name, of: Int.self, unit: unit, description: description, callback: callback)
  }

  /// Reports a total whose numbers have another type, such as `Double`.
  ///
  /// ``observableCounter(_:unit:description:callback:)`` says what `callback` must do.
  @discardableResult
  public func observableCounter<Value: MetricNumber>(
    _ name: String, of: Value.Type, unit: String = "", description: String = "",
    callback: @escaping @Sendable (Observer<Value>) -> Void
  ) -> ObservableRegistration {
    observe(instrument(.observableCounter, name, Value.self, unit, description), callback)
  }

  /// Reports how many there are of things that come and go, each time metrics are collected.
  ///
  /// ``observableCounter(_:unit:description:callback:)`` says what `callback` must do.
  @discardableResult
  public func observableUpDownCounter(
    _ name: String, unit: String = "", description: String = "", callback: @escaping @Sendable (Observer<Int>) -> Void
  ) -> ObservableRegistration {
    observableUpDownCounter(name, of: Int.self, unit: unit, description: description, callback: callback)
  }

  /// Reports a level whose numbers have another type, such as `Double`.
  ///
  /// ``observableCounter(_:unit:description:callback:)`` says what `callback` must do.
  @discardableResult
  public func observableUpDownCounter<Value: MetricNumber>(
    _ name: String, of: Value.Type, unit: String = "", description: String = "",
    callback: @escaping @Sendable (Observer<Value>) -> Void
  ) -> ObservableRegistration {
    observe(instrument(.observableUpDownCounter, name, Value.self, unit, description), callback)
  }

  /// Reports a value that makes no sense as a sum, each time metrics are collected.
  ///
  /// ``observableCounter(_:unit:description:callback:)`` says what `callback` must do.
  @discardableResult
  public func observableGauge(
    _ name: String, unit: String = "", description: String = "", callback: @escaping @Sendable (Observer<Int>) -> Void
  ) -> ObservableRegistration {
    observableGauge(name, of: Int.self, unit: unit, description: description, callback: callback)
  }

  /// Reports a value whose numbers have another type, such as `Double`.
  ///
  /// ``observableCounter(_:unit:description:callback:)`` says what `callback` must do.
  @discardableResult
  public func observableGauge<Value: MetricNumber>(
    _ name: String, of: Value.Type, unit: String = "", description: String = "",
    callback: @escaping @Sendable (Observer<Value>) -> Void
  ) -> ObservableRegistration {
    observe(instrument(.observableGauge, name, Value.self, unit, description), callback)
  }

  private func instrument<Value: MetricNumber>(
    _ kind: InstrumentKind, _ name: String, _ type: Value.Type, _ unit: String, _ description: String,
    buckets: [Double]? = nil
  ) -> Instrument? {
    metrics.instrument(
      .init(
        scope: OTLPRequest.scopeName, name: name, kind: kind, unit: unit, description: description,
        isInteger: type == Int.self), buckets: buckets)
  }

  private func observe<Value: MetricNumber>(
    _ instrument: Instrument?, _ callback: @escaping @Sendable (Observer<Value>) -> Void
  ) -> ObservableRegistration {
    ObservableRegistration(
      pipeline: metrics, callback: instrument.map { metrics.observe($0) { callback(Observer(list: $0)) } })
  }

  fileprivate func record(
    _ instrument: Instrument?, _ value: some MetricNumber, _ attributes: [String: AttributeValue]
  ) {
    guard let instrument else { return }
    let context = currentContext
    guard let token = context?.token ?? gate.token else { return }
    instrument.record(value.metricValue, attributes, context?.spanContext, token)
  }

  /// Has `o11y.schema.violations` report what broke the specification.
  func observeViolations() {
    let definition = Instrument.Definition(
      scope: OTLPRequest.scopeName, name: Spec.Metric.schemaViolations, kind: .observableCounter, unit: "{violation}",
      description: "Telemetry records that violated the libo11y specification.", isInteger: true)
    guard let instrument = metrics.instrument(definition) else { return }
    _ = metrics.observe(instrument) { [violations] list in
      for (key, count) in violations.totals {
        list.add(
          .init(
            value: .int(count),
            attributes: [Spec.Attr.signal: .string(key.signal.rawValue), Spec.Attr.rule: .string(key.rule)]))
      }
    }
  }
}

extension Telemetry {
  /// A number that only grows. ``Telemetry/counter(_:of:unit:description:)`` makes one.
  public struct Counter<Value: MetricNumber>: Sendable {
    fileprivate let telemetry: Telemetry
    fileprivate let instrument: Instrument?

    /// Adds `value`, which must not be negative. Inside a sampled span, the span becomes an example for the metric.
    public func add(_ value: Value, attributes: [String: AttributeValue] = [:]) {
      telemetry.record(instrument, value, attributes)
    }
  }

  /// A number that goes up and down. ``Telemetry/upDownCounter(_:of:unit:description:)`` makes one.
  public struct UpDownCounter<Value: MetricNumber>: Sendable {
    fileprivate let telemetry: Telemetry
    fileprivate let instrument: Instrument?

    /// Adds `value`, or takes it off when it is negative.
    public func add(_ value: Value, attributes: [String: AttributeValue] = [:]) {
      telemetry.record(instrument, value, attributes)
    }
  }

  /// How values are spread. ``Telemetry/histogram(_:of:unit:description:buckets:)`` makes one.
  public struct Histogram<Value: MetricNumber>: Sendable {
    fileprivate let telemetry: Telemetry
    fileprivate let instrument: Instrument?

    /// Counts `value`.
    public func record(_ value: Value, attributes: [String: AttributeValue] = [:]) {
      telemetry.record(instrument, value, attributes)
    }
  }

  /// A value of which the last one counts. ``Telemetry/gauge(_:of:unit:description:)`` makes one.
  public struct Gauge<Value: MetricNumber>: Sendable {
    fileprivate let telemetry: Telemetry
    fileprivate let instrument: Instrument?

    /// Replaces the value of these attributes.
    public func record(_ value: Value, attributes: [String: AttributeValue] = [:]) {
      telemetry.record(instrument, value, attributes)
    }
  }

  /// Takes the values that a callback reports. It ends when the callback returns.
  public struct Observer<Value: MetricNumber>: Sendable {
    fileprivate let list: ObservationList

    /// Reports a value. A counter adds the values with the same attributes, and a gauge takes the last one.
    public func observe(_ value: Value, attributes: [String: AttributeValue] = [:]) {
      list.add(.init(value: value.metricValue, attributes: attributes))
    }
  }

  /// A callback that reports values. It needs no owner.
  public struct ObservableRegistration: Sendable {
    fileprivate let pipeline: MetricPipeline
    fileprivate let callback: ObservableCallback?

    /// Ends the callback. A call that has begun goes on.
    public func cancel() { callback.map(pipeline.remove) }
  }
}

extension Telemetry.Counter where Value == Int {
  /// Adds one.
  public func add(attributes: [String: AttributeValue] = [:]) { add(1, attributes: attributes) }
}

import CLibo11yZlib

/// Compresses OTLP request bodies.
enum Gzip {
  /// The gzip form (RFC 1952) of `input`, or nil when zlib cannot allocate its state or the input is
  /// longer than zlib can count. A caller then sends the body uncompressed.
  static func compress(_ input: [UInt8]) -> [UInt8]? {
    guard let length = uInt(exactly: input.count) else { return nil }
    var stream = z_stream()
    // 15 is the largest window, and 16 more asks for the gzip header and trailer.
    let started = deflateInit2_(
      &stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size))
    guard started == Z_OK else { return nil }
    defer { deflateEnd(&stream) }

    guard let capacity = uInt(exactly: deflateBound(&stream, uLong(length))) else { return nil }
    let output = [UInt8](unsafeUninitializedCapacity: Int(capacity)) { target, count in
      let status = input.withUnsafeBufferPointer { source in
        // zlib reads the input and never writes it. Its type predates const.
        stream.next_in = UnsafeMutablePointer(mutating: source.baseAddress)
        stream.avail_in = length
        stream.next_out = target.baseAddress
        stream.avail_out = capacity
        return deflate(&stream, Z_FINISH)
      }
      count = status == Z_STREAM_END ? Int(capacity - stream.avail_out) : 0
    }
    return output.isEmpty ? nil : output
  }
}

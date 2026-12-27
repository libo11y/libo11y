import CLibo11yZlib
import Foundation
import Testing

@testable import Libo11y

/// Decodes gzip with zlib's own decoder, which rejects a raw DEFLATE stream or a bad trailer.
private func gunzip(_ input: [UInt8], capacity: Int) throws -> [UInt8] {
  var stream = z_stream()
  try #require(inflateInit2_(&stream, 15 + 16, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK)
  defer { inflateEnd(&stream) }
  var input = input
  var output = [UInt8](repeating: 0, count: capacity + 1)
  let status = input.withUnsafeMutableBufferPointer { source in
    output.withUnsafeMutableBufferPointer { target in
      stream.next_in = source.baseAddress
      stream.avail_in = uInt(source.count)
      stream.next_out = target.baseAddress
      stream.avail_out = uInt(target.count)
      return inflate(&stream, Z_FINISH)
    }
  }
  try #require(status == Z_STREAM_END)
  return Array(output.prefix(Int(stream.total_out)))
}

@Suite struct GzipTests {
  @Test(arguments: [0, 1, 1_000, 3_000_000]) func roundTrips(_ count: Int) throws {
    let input = (0..<count).map { UInt8(truncatingIfNeeded: $0 &* 31 ^ $0 >> 7) }
    let packed = try #require(Gzip.compress(input))
    #expect(packed.starts(with: [0x1f, 0x8b, 0x08]))
    #expect(try gunzip(packed, capacity: count) == input)
  }

  @Test func makesRepetitiveInputSmaller() throws {
    let packed = try #require(Gzip.compress([UInt8](repeating: 7, count: 100_000)))
    #expect(packed.count < 1_000)
  }
}

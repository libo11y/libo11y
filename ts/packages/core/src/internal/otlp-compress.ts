/**
 * Gzip compression over the Web CompressionStream API, with graceful fallback when unavailable.
 */

type CompressionStreamCtor = new (format: "gzip") => CompressionStream;

function compressionStreamCtor(): CompressionStreamCtor | undefined {
  const ctor = (globalThis as { CompressionStream?: CompressionStreamCtor }).CompressionStream;
  return typeof ctor === "function" ? ctor : undefined;
}

/** Reports whether the current runtime supports CompressionStream("gzip"). */
export function canGzip(): boolean {
  const Ctor = compressionStreamCtor();
  if (Ctor === undefined) return false;
  try {
    new Ctor("gzip");
    return true;
  } catch {
    return false;
  }
}

/**
 * Compresses body with gzip via CompressionStream, or returns undefined when CompressionStream
 * is unavailable or fails. Never rejects.
 */
export async function gzipBytes(body: Uint8Array): Promise<Uint8Array | undefined> {
  const Ctor = compressionStreamCtor();
  if (Ctor === undefined) return undefined;
  try {
    const stream = new Blob([body as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new Ctor("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return undefined;
  }
}

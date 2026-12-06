import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { canGzip, gzipBytes } from "./otlp-compress.ts";

test("canGzip and gzipBytes compress via CompressionStream", async () => {
  assert.equal(canGzip(), true);
  const input = new TextEncoder().encode("hello compressed world ".repeat(20));
  const compressed = await gzipBytes(input);
  assert.ok(compressed !== undefined);
  assert.deepEqual(new Uint8Array(gunzipSync(compressed)), input);
});

test("canGzip and gzipBytes fall back cleanly when CompressionStream is missing or throws", async (t) => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, "CompressionStream");
  t.after(() => {
    if (desc !== undefined) Object.defineProperty(globalThis, "CompressionStream", desc);
  });

  Object.defineProperty(globalThis, "CompressionStream", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  assert.equal(canGzip(), false);
  assert.equal(await gzipBytes(Uint8Array.of(1, 2, 3)), undefined);

  Object.defineProperty(globalThis, "CompressionStream", {
    value: class Broken {
      constructor() {
        throw new Error("unsupported");
      }
    },
    configurable: true,
    writable: true,
  });
  assert.equal(canGzip(), false);
  assert.equal(await gzipBytes(Uint8Array.of(1, 2, 3)), undefined);
});

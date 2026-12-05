import assert from "node:assert/strict";
import { test } from "node:test";
import { detectWorkersResource } from "./resource.ts";

function withUserAgent<T>(userAgent: string, fn: () => Promise<T>): Promise<T> {
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent },
    configurable: true,
    writable: true,
  });
  return fn().finally(() => {
    if (before === undefined) delete (globalThis as { navigator?: unknown }).navigator;
    else Object.defineProperty(globalThis, "navigator", before);
  });
}

test("the detected layer names the SDK, Cloudflare and, under workerd, the runtime", async () => {
  const { detected, fromEnv } = await withUserAgent("Cloudflare-Workers", () =>
    detectWorkersResource(false, {
      OTEL_RESOURCE_ATTRIBUTES: "service.namespace=teeming,deployment.environment.name=staging",
      OTEL_SERVICE_NAME: " api ",
    }),
  );
  assert.equal(detected["telemetry.sdk.name"], "opentelemetry");
  assert.equal(detected["telemetry.sdk.language"], "webjs");
  assert.equal(typeof detected["telemetry.sdk.version"], "string");
  assert.equal(detected["cloud.provider"], "cloudflare");
  assert.equal(detected["process.runtime.name"], "workerd");
  assert.equal(detected["process.runtime.description"], "Cloudflare Workers");
  assert.equal(detected["host.name"], undefined);
  assert.deepEqual(fromEnv, {
    "service.namespace": "teeming",
    "deployment.environment.name": "staging",
    "service.name": "api",
  });
});

test("outside workerd there is no runtime attribute, and hermetic mode reads no variable", async () => {
  const { detected, fromEnv } = await withUserAgent("Node.js/24", () =>
    detectWorkersResource(true, { OTEL_SERVICE_NAME: "api" }),
  );
  assert.equal(detected["process.runtime.name"], undefined);
  assert.equal(detected["cloud.provider"], "cloudflare");
  assert.deepEqual(fromEnv, {});
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Telemetry } from "../telemetry.ts";
import {
  getPropagationConfig,
  PROPAGATION_SYMBOL,
  type PropagationConfig,
  setPropagationConfig,
} from "./propagation.ts";

test("PROPAGATION_SYMBOL uses Symbol.for and get/setPropagationConfig attaches non-enumerable config", () => {
  assert.equal(PROPAGATION_SYMBOL, Symbol.for("libo11y.propagation"));
  const handle = {} as Telemetry;
  assert.equal(getPropagationConfig(undefined), undefined);
  assert.equal(getPropagationConfig(handle), undefined);

  const config: PropagationConfig = {
    runtime: "browser",
    isRecording: () => true,
    shouldPropagate: (url) => url.origin === "https://api.example.com",
    isIgnored: (url) => url.pathname.startsWith("/_o11y/"),
  };
  setPropagationConfig(handle, config);
  assert.equal(getPropagationConfig(handle), config);
  assert.equal(config.shouldPropagate(new URL("https://api.example.com/rpc")), true);
  assert.equal(config.isIgnored(new URL("https://api.example.com/_o11y/v1/traces")), true);
  assert.deepEqual(Object.keys(handle), []);

  const wrapped: PropagationConfig = {
    ...config,
    runtime: "react-native",
    isRecording: () => false,
    fetch: globalThis.fetch,
  };
  setPropagationConfig(handle, wrapped);
  assert.equal(getPropagationConfig(handle), wrapped);
});

test("getPropagationConfig ignores invalid shapes and throwing getters", () => {
  const invalid = { [PROPAGATION_SYMBOL]: { runtime: "unknown" } } as unknown as Telemetry;
  assert.equal(getPropagationConfig(invalid), undefined);

  const throwing = {} as Telemetry;
  Object.defineProperty(throwing, PROPAGATION_SYMBOL, {
    get() {
      throw new Error("boom");
    },
  });
  assert.equal(getPropagationConfig(throwing), undefined);
});

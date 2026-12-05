/**
 * Workers resource detection, in the two layers core merges.
 *
 * The detected layer holds what an isolate can say about itself without inventing attributes: the
 * upstream telemetry.sdk.* attributes with telemetry.sdk.language "webjs" (a Worker is a V8 isolate
 * with the web platform's APIs, whichever upstream build a bundler picked), cloud.provider
 * "cloudflare", and process.runtime.name "workerd" with its description when the runtime says it
 * is Cloudflare Workers. A Worker has no host name, process ID or container to report. Core adds
 * service.instance.id, a random UUID per isolate.
 *
 * The environment layer is OTEL_RESOURCE_ATTRIBUTES, then OTEL_SERVICE_NAME, from the Worker's env
 * bindings. It is empty in hermetic mode.
 */
import type { ResourceLayers } from "@libo11y/core";
import type { Attributes } from "@opentelemetry/api";
import { SDK_INFO } from "@opentelemetry/core";
import { type OtelEnv, parseKeyValues } from "./env.ts";

const WORKERS_USER_AGENT = "Cloudflare-Workers";

function isWorkerd(): boolean {
  try {
    return (
      (globalThis as { navigator?: { userAgent?: unknown } }).navigator?.userAgent === WORKERS_USER_AGENT
    );
  } catch {
    return false;
  }
}

/** Detects the Workers resource layers from env. fromEnv is empty when hermetic is true. */
export async function detectWorkersResource(hermetic: boolean, env: OtelEnv): Promise<ResourceLayers> {
  const sdk = Object.fromEntries(Object.entries(SDK_INFO).filter(([k]) => k.startsWith("telemetry.sdk.")));
  const detected: Attributes = {
    ...sdk,
    "telemetry.sdk.language": "webjs",
    "cloud.provider": "cloudflare",
    ...(isWorkerd()
      ? { "process.runtime.name": "workerd", "process.runtime.description": "Cloudflare Workers" }
      : {}),
  };
  if (hermetic) return { detected, fromEnv: {} };
  const fromEnv: Attributes = parseKeyValues(env.OTEL_RESOURCE_ATTRIBUTES);
  const serviceName = env.OTEL_SERVICE_NAME?.trim();
  if (serviceName !== undefined && serviceName !== "") fromEnv["service.name"] = serviceName;
  return { detected, fromEnv };
}

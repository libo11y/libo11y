/**
 * Workerd fixture for tenant routing, public edge stripping, Durable Object baggage propagation,
 * and cumulative + delta dual export over two separate service bindings.
 */
import { metrics, trace } from "@opentelemetry/api";
import {
  currentTenant,
  instrument,
  instrumentServe,
  scheduleFlush,
  setRoute,
  setup,
  traceDurableObjectMethod,
  traceDurableObjectStub,
  type WaitUntil,
  type WorkersOptions,
  withTenant,
} from "../index.ts";

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): Fetcher;
}

interface Env {
  readonly LEGACY_OTLP: Fetcher;
  readonly GATEWAY_OTLP: Fetcher;
  readonly ROOM: DurableObjectNamespace;
  readonly [key: string]: unknown;
}

function workerOptions(env: Env): WorkersOptions {
  return {
    serviceName: "workerd-dual-tenant",
    environment: "staging",
    console: false,
    metricsFlushIntervalMillis: 0,
    tenantAttribute: "teeming.tenant",
    env,
    exporter: {
      name: "legacy",
      endpoint: "http://legacy.internal",
      fetch: (req) => env.LEGACY_OTLP.fetch(req),
      temporalityPreference: "cumulative",
      protocol: "http/json",
    },
    additionalExporters: [
      {
        name: "gateway",
        endpoint: "http://gateway.internal",
        fetch: (req) => env.GATEWAY_OTLP.fetch(req),
        temporalityPreference: "delta",
        protocol: "http/json",
      },
    ],
  };
}

export class Room {
  private readonly state: WaitUntil;
  private readonly env: Env;

  constructor(state: WaitUntil, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const telemetry = await setup(workerOptions(this.env));
    const sync = traceDurableObjectMethod(
      "Room",
      "sync",
      async () => {
        telemetry.logger.info("room synced");
        return currentTenant() ?? "";
      },
      { telemetry },
    );
    const serve = instrumentServe(async () => new Response(await sync()), {
      telemetry,
      route: () => "/room",
    });
    try {
      return await serve(request);
    } finally {
      scheduleFlush(this.state, telemetry, { forceMetrics: true });
    }
  }
}

const handler: { fetch(request: Request, env: Env): Promise<Response> } = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const telemetry = await setup(workerOptions(env));
    const url = new URL(request.url);
    if (url.pathname === "/edge-check") {
      setRoute("/edge-check");
      const seenBaggage = request.headers.get("baggage");
      const seenTenant = currentTenant();
      telemetry.logger.info("edge checked");
      return Response.json({ seenBaggage, seenTenant: seenTenant ?? null });
    }

    setRoute("/org/:id");
    const orgId = url.pathname.split("/").pop() ?? "org_default";
    return withTenant(orgId, async () => {
      return trace.getTracer("app").startActiveSpan("org.work", async (span) => {
        try {
          telemetry.logger.info("org handled");
          metrics.getMeter("app").createCounter("org.hits").add(1);
          const rawStub = env.ROOM.get(env.ROOM.idFromName(orgId));
          const stub = traceDurableObjectStub("Room", rawStub, { telemetry });
          const doRes = await stub.fetch(new Request("https://room.internal/room"));
          const doTenant = await doRes.text();
          return Response.json({ tenant: currentTenant(), doTenant });
        } finally {
          span.end();
        }
      });
    });
  },
};

const worker: typeof handler = instrument(handler, { options: workerOptions });
export default worker;

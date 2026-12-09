/**
 * Workerd fixture for tenant routing, public edge stripping, Durable Object fetch + RPC
 * propagation, Service Binding fetch + RPC propagation, queue carrier handoff, and cumulative +
 * delta dual export over two separate service bindings.
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { captureContext, startLinkedSpan } from "@libo11y/core";
import { context, metrics, trace } from "@opentelemetry/api";
import {
  attachQueueCarrier,
  currentTenant,
  extractQueueCarrier,
  instrument,
  instrumentServe,
  scheduleFlush,
  setRoute,
  setup,
  traceDurableObjectMethod,
  traceDurableObjectStub,
  traceQueueBatch,
  traceRpcMethod,
  traceServiceBinding,
  type WorkersOptions,
  withTenant,
} from "../index.ts";

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface InternalSvcBinding extends Fetcher {
  audit(action: string): Promise<{ readonly action: string; readonly tenant: string | null }>;
}

interface RoomStub extends Fetcher {
  postNote(text: string): Promise<{ readonly text: string; readonly tenant: string | null }>;
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): RoomStub;
}

interface Env {
  readonly LEGACY_OTLP: Fetcher;
  readonly GATEWAY_OTLP: Fetcher;
  readonly RPC_CARRIER_SECRET: string;
  readonly ROOM?: DurableObjectNamespace;
  readonly INTERNAL_SVC?: InternalSvcBinding;
  readonly [key: string]: unknown;
}

function workerOptions(env: Env, serviceName = "workerd-dual-tenant"): WorkersOptions {
  return {
    serviceName,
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

export class Room extends DurableObject<Env> {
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
      trustBoundary: "internal",
    });
    try {
      return await serve(request);
    } finally {
      scheduleFlush(this.ctx, telemetry, { forceMetrics: true });
    }
  }

  async postNote(...args: unknown[]): Promise<{ readonly text: string; readonly tenant: string | null }> {
    const telemetry = await setup(workerOptions(this.env));
    const traced = traceDurableObjectMethod(
      "Room",
      "postNote",
      async (text: string) => {
        telemetry.logger.info("room note posted");
        return { text, tenant: currentTenant() ?? null };
      },
      { telemetry, acceptRpcCarrier: true, rpcCarrierSecret: this.env.RPC_CARRIER_SECRET },
    );
    try {
      return await (
        traced as (...a: unknown[]) => Promise<{ readonly text: string; readonly tenant: string | null }>
      )(...args);
    } finally {
      scheduleFlush(this.ctx, telemetry, { forceMetrics: true });
    }
  }
}

export class InternalWorker extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const telemetry = await setup(workerOptions(this.env, "workerd-internal-svc"));
    const serve = instrumentServe(
      async () => {
        telemetry.logger.info("internal svc fetch");
        return Response.json({ tenant: currentTenant() ?? null });
      },
      { telemetry, route: () => "/internal/ping", trustBoundary: "internal" },
    );
    try {
      return await serve(request);
    } finally {
      scheduleFlush(this.ctx, telemetry, { forceMetrics: true });
    }
  }

  async audit(...args: unknown[]): Promise<{ readonly action: string; readonly tenant: string | null }> {
    const telemetry = await setup(workerOptions(this.env, "workerd-internal-svc"));
    const traced = traceRpcMethod(
      "InternalSvc",
      "audit",
      async (action: string) => {
        telemetry.logger.info("internal svc audit");
        return { action, tenant: currentTenant() ?? null };
      },
      { telemetry, acceptRpcCarrier: true, rpcCarrierSecret: this.env.RPC_CARRIER_SECRET },
    );
    try {
      return await (
        traced as (...a: unknown[]) => Promise<{ readonly action: string; readonly tenant: string | null }>
      )(...args);
    } finally {
      scheduleFlush(this.ctx, telemetry, { forceMetrics: true });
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
          metrics.getMeter("app").createUpDownCounter("org.active").add(1);

          let doTenant = "";
          let doRpcTenant: string | null = null;
          if (env.ROOM !== undefined) {
            const rawStub = env.ROOM.get(env.ROOM.idFromName(orgId));
            const stub = traceDurableObjectStub("Room", rawStub, {
              telemetry,
              propagateRpcContext: true,
              rpcCarrierSecret: env.RPC_CARRIER_SECRET,
            });
            const doRes = await stub.fetch(new Request("https://room.internal/room"));
            doTenant = await doRes.text();
            const rpcRes = await stub.postNote("hello-rpc");
            doRpcTenant = rpcRes.tenant;
          }

          let svcFetchTenant: string | null = null;
          let svcRpcTenant: string | null = null;
          if (env.INTERNAL_SVC !== undefined) {
            const svc = traceServiceBinding("InternalSvc", env.INTERNAL_SVC, {
              telemetry,
              propagateRpcContext: true,
              rpcCarrierSecret: env.RPC_CARRIER_SECRET,
            });
            const svcRes = await svc.fetch(new Request("https://internal.svc/internal/ping"));
            svcFetchTenant = ((await svcRes.json()) as { tenant: string | null }).tenant;
            const auditRes = await svc.audit("note-created");
            svcRpcTenant = auditRes.tenant;
          }

          // Queue carrier hop inside workerd.
          const queuedPayload = attachQueueCarrier({ event: "note.created" }, captureContext(telemetry));
          let queueTenant: string | null = null;
          await traceQueueBatch(
            { queue: "events", messages: [{ id: "m-1", body: queuedPayload }] },
            async () => {
              const extracted = extractQueueCarrier(queuedPayload);
              const { context: qCtx, span: qSpan } = startLinkedSpan(telemetry, extracted, "queue.note");
              context.with(qCtx, () => {
                queueTenant = currentTenant() ?? null;
                telemetry.logger.info("queue note handled");
              });
              qSpan.end();
            },
            { telemetry },
          );

          return Response.json({
            tenant: currentTenant(),
            doTenant,
            doRpcTenant,
            svcFetchTenant,
            svcRpcTenant,
            queueTenant,
          });
        } finally {
          span.end();
        }
      });
    });
  },
};

const worker: typeof handler = instrument(handler, { options: (env) => workerOptions(env) });
export default worker;

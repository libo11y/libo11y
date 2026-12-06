/**
 * The Worker workerd.test.ts bundles and runs under workerd. It sets telemetry up from its env
 * bindings and serves through instrument.
 * - /work/:id starts a span, writes a log and adds to a counter.
 * - /do/:id calls the Counter Durable Object through traceDurableObjectStub, and the object
 *   serves through instrumentServe + traceDurableObjectMethod and flushes through its waitUntil.
 * - /queue captures a detached Carrier, attaches it with attachQueueCarrier, and processes a
 *   simulated queue batch through traceQueueBatch (verifying linked CONSUMER span).
 * - /_o11y/* forwards through createRumProxy with trustedEdge enabled to the RUM_GATEWAY binding.
 */
import { captureContext } from "@libo11y/core";
import { metrics, trace } from "@opentelemetry/api";
import {
  attachQueueCarrier,
  createRumProxy,
  instrument,
  instrumentServe,
  isRumProxyPath,
  scheduleFlush,
  setRoute,
  setup,
  type Telemetry,
  traceDurableObjectMethod,
  traceDurableObjectStub,
  traceQueueBatch,
  type WaitUntil,
  type WorkersOptions,
} from "../index.ts";

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): Fetcher;
}

interface Env {
  readonly SERVICE_NAME: string;
  readonly OTLP?: Fetcher;
  readonly RUM_GATEWAY?: Fetcher;
  readonly RUM_EDGE_SECRET?: string;
  readonly COUNTER?: DurableObjectNamespace;
  readonly [key: string]: unknown;
}

function options(env: Env): WorkersOptions {
  const binding = env.OTLP;
  return {
    serviceName: env.SERVICE_NAME,
    environment: "test",
    console: false,
    metricsFlushIntervalMillis: 0,
    env,
    ...(binding === undefined
      ? {}
      : { exporter: { fetch: (req: Request) => binding.fetch(req), compression: "gzip" as const } }),
  };
}

async function work(request: Request, telemetry: Telemetry): Promise<Response> {
  setRoute("/work/:id");
  const id = new URL(request.url).pathname.split("/").pop() ?? "";
  return trace.getTracer("smoke").startActiveSpan("work", async (span) => {
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      telemetry.logger.info("working", { "work.id": id });
      metrics.getMeter("smoke").createCounter("smoke.work").add(1, { "work.kind": "smoke" });
      const body = { id, traceId: span.spanContext().traceId, now: Date.now() };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    } finally {
      span.end();
    }
  });
}

/** A Durable Object that serves through instrumentServe and traces a method via traceDurableObjectMethod. */
export class Counter {
  private readonly state: WaitUntil;
  private readonly env: Env;
  private count = 0;

  constructor(state: WaitUntil, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const telemetry = await setup(options(this.env));
    const bump = traceDurableObjectMethod(
      "Counter",
      "increment",
      async () => {
        this.count++;
        telemetry.logger.info("counted", { "counter.value": this.count });
        return this.count;
      },
      { telemetry },
    );
    const serve = instrumentServe(
      async () => {
        const next = await bump();
        return new Response(String(next));
      },
      { telemetry, route: () => "/counter" },
    );
    try {
      return await serve(request);
    } finally {
      scheduleFlush(this.state, telemetry);
    }
  }
}

const handler: { fetch(request: Request, env: Env): Promise<Response> } = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (isRumProxyPath(url.pathname)) {
      setRoute("/_o11y/*");
      const proxy = createRumProxy({
        gatewayOrigin: "http://rum-gateway.internal",
        ...(env.RUM_GATEWAY === undefined
          ? {}
          : { fetch: (req: Request) => (env.RUM_GATEWAY as Fetcher).fetch(req) }),
        ...(env.RUM_EDGE_SECRET === undefined ? {} : { trustedEdge: { secret: env.RUM_EDGE_SECRET } }),
      });
      return proxy(request);
    }

    // Memoized: the telemetry instrument set up for this isolate.
    const telemetry = await setup(options(env));
    const path = url.pathname;
    if (path.startsWith("/do/") && env.COUNTER !== undefined) {
      setRoute("/do/:id");
      const counter = env.COUNTER;
      const rawStub = counter.get(counter.idFromName(path.slice(4)));
      const stub = traceDurableObjectStub("Counter", rawStub, { telemetry });
      return stub.fetch(new Request("https://counter.internal/counter"));
    }
    if (path === "/queue") {
      setRoute("/queue");
      const originCarrier = trace.getTracer("smoke").startActiveSpan("enqueue", (s) => {
        const c = captureContext(telemetry);
        s.end();
        return c;
      });
      const payload = attachQueueCarrier({ event: "sync" }, originCarrier);
      await traceQueueBatch(
        { queue: "projection", messages: [{ id: "q-1", body: payload }] },
        async () => {
          telemetry.logger.info("queued");
        },
        { telemetry },
      );
      return new Response("queued");
    }
    return work(request, telemetry);
  },
};

const worker: typeof handler = instrument(handler, { options });
export default worker;

/**
 * The Worker workerd.test.ts bundles and runs under workerd. It sets telemetry up from its env
 * bindings and serves through instrument. /work/:id starts a span, writes a log and adds to a
 * counter. /do/:id calls the Counter Durable Object through instrumentFetch, and the object serves
 * through instrumentServe and flushes through its own waitUntil. With an OTLP service binding it
 * exports through that binding's fetch, gzip-compressed; without one it exports through the global
 * fetch to OTEL_EXPORTER_OTLP_ENDPOINT.
 */
import { metrics, trace } from "@opentelemetry/api";
import {
  instrument,
  instrumentFetch,
  instrumentServe,
  scheduleFlush,
  setRoute,
  setup,
  type Telemetry,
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

/** A Durable Object that serves through instrumentServe and flushes through its state's waitUntil. */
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
    const serve = instrumentServe(
      async () => {
        this.count++;
        telemetry.logger.info("counted", { "counter.value": this.count });
        return new Response(String(this.count));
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
    // Memoized: the telemetry instrument set up for this isolate.
    const telemetry = await setup(options(env));
    const path = new URL(request.url).pathname;
    if (path.startsWith("/do/") && env.COUNTER !== undefined) {
      setRoute("/do/:id");
      const counter = env.COUNTER;
      const stub = counter.get(counter.idFromName(path.slice(4)));
      const viaStub = ((input: string | URL | Request, init?: RequestInit) =>
        stub.fetch(
          input instanceof Request ? new Request(input, init) : new Request(String(input), init),
        )) as typeof fetch;
      const call = instrumentFetch(viaStub, { telemetry });
      return call("https://counter.internal/counter");
    }
    return work(request, telemetry);
  },
};

const worker: typeof handler = instrument(handler, { options });
export default worker;

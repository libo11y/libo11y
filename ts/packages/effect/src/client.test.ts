/**
 * Client telemetry and single-carrier gated propagation tests covering:
 * - createTelemetryRef + clientLayer (dark before load, live activation after set)
 * - Full HTTP & HTTP RPC (unbatched direct ancestry + batched linked RpcClient.batch ancestry)
 *   matrix across before-setup, pending consent, granted, revoked, killed/safe mode, unapproved
 *   origin, ignored URL, custom propagator fields & pre-existing header stripping
 * - Runtime-explicit redirect handling: server hop-by-hop validation (307 cross-origin stripping,
 *   same-origin ignored stripping, 302 POST->GET, ReadableStream guard, maxRedirects), browser
 *   default redirect:"follow" on httpClientLayer vs default redirect:"error" on rpcProtocolHttpLayer,
 *   and React Native depth-guarded untracedFetch seam
 * - WebSocket & Socket RPC write-time revocation gate (webSocketConstructorLayer,
 *   gateWebSocketConstructor, gateSocketRpcProtocol) including revoking consent while a frame is
 *   queued awaiting socket open (latch.whenOpen), wss:/ws: scheme matching, JSON & NDJSON frames,
 *   and binary protocol gating.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Telemetry } from "@libo11y/core";
import { type PropagationConfig, setPropagationConfig } from "@libo11y/core/internal";
import { createRecorder, type Recorder } from "@libo11y/test";
import {
  type Context as OtelContext,
  SpanKind,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
  trace,
} from "@opentelemetry/api";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Tracer from "effect/Tracer";
import {
  clientLayer,
  createTelemetryRef,
  gateSocketRpcProtocol,
  httpClientLayer,
  layer,
  type RedirectMode,
  rpcProtocolHttpLayer,
  webSocketConstructorLayer,
} from "./index.ts";

class PingRpc extends Rpc.make("Ping", {
  payload: { value: Schema.String },
  success: Schema.String,
}) {}

const TestGroup = RpcGroup.make(PingRpc);

async function withRecorder(fn: (rec: Recorder) => Promise<void>): Promise<void> {
  const rec = await createRecorder();
  try {
    await fn(rec);
  } finally {
    await rec.shutdown();
  }
}

function attachPropagation(telemetry: Telemetry, config: PropagationConfig): Telemetry {
  setPropagationConfig(telemetry, config);
  return telemetry;
}

function makeFakeWebSocket() {
  const listeners = new Map<string, Set<{ fn: (ev: Socket.WebSocketEvent) => void; once: boolean }>>();
  const sent: Array<string | Uint8Array<ArrayBuffer>> = [];
  let readyState = 0; // CONNECTING

  const emit = (type: string, ev: Socket.WebSocketEvent = {}): void => {
    const set = listeners.get(type);
    if (set === undefined) return;
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry);
      entry.fn(ev);
    }
  };

  const ws: Socket.WebSocketLike = {
    get readyState() {
      return readyState;
    },
    addEventListener(type, listener, options) {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add({ fn: listener, once: options?.once === true });
    },
    removeEventListener(type, listener) {
      const set = listeners.get(type);
      if (set === undefined) return;
      for (const entry of set) {
        if (entry.fn === listener) set.delete(entry);
      }
    },
    close(code = 1000, reason = "") {
      readyState = 3;
      emit("close", { code, reason });
    },
    send(data) {
      sent.push(data);
    },
  };

  return {
    ws,
    sent,
    open() {
      readyState = 1;
      emit("open", {});
    },
    receive(data: string | Uint8Array) {
      emit("message", { data });
    },
  };
}

/** Matches WebSocket scheme mapping: https: allows wss: (never ws:), http: allows ws:. */
function matchOriginWithWs(url: URL, allowedOrigins: readonly string[]): boolean {
  const mappedOrigin =
    url.protocol === "wss:"
      ? `https://${url.host}`
      : url.protocol === "ws:"
        ? `http://${url.host}`
        : url.origin;
  return allowedOrigins.includes(url.origin) || allowedOrigins.includes(mappedOrigin);
}

test("createTelemetryRef + clientLayer stays dark before set() and activates spans, logs, and metrics once attached", () =>
  withRecorder(async (rec) => {
    const ref = createTelemetryRef();
    const clicks = Metric.counter("client.clicks", { incremental: true });
    const cLayer = clientLayer(ref);

    // Before ref.set: silent no-op, nothing exported.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.log("before-load");
        yield* Metric.update(clicks, 1);
      }).pipe(Effect.withSpan("dark.op"), Effect.provide(cLayer)),
    );
    assert.equal(rec.spans().length, 0);
    assert.equal(rec.logs().length, 0);

    // Attach telemetry handle -> module-level layer immediately activates.
    ref.set(rec.telemetry);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.log("after-load");
        yield* Metric.update(clicks, 2);
      }).pipe(Effect.withSpan("live.op"), Effect.provide(cLayer)),
    );

    const liveSpan = rec.spans().find((s) => s.name === "live.op");
    assert.ok(liveSpan !== undefined, "expected live.op span after ref.set");
    assert.equal(
      rec.spans().some((s) => s.name === "dark.op"),
      false,
    );
    const liveLog = rec.logs().find((l) => l.body === "after-load");
    assert.equal(liveLog?.traceId, liveSpan.spanContext().traceId);
    assert.equal(liveLog?.spanId, liveSpan.spanContext().spanId);
    const collected = await rec.metrics();
    const mClicks = collected.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "client.clicks");
    assert.equal(mClicks?.dataPoints[0]?.value, 2);
  }));

function readBodyText(body: RequestInit["body"] | undefined): string {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return "";
}

test("HTTP RPC unbatched single-carrier matrix: dark, pending, granted (direct ancestry), revoked, killed, origin, custom propagator", () =>
  withRecorder(async (rec) => {
    const captured: Array<{
      readonly url: string;
      readonly headers: Headers;
      readonly bodyText: string;
      readonly redirect: RedirectMode | undefined;
    }> = [];

    // Spin up a real Effect RpcServer HTTP router on the same recorder to verify end-to-end ancestry.
    const serverHandlers = TestGroup.toLayer({
      Ping: ({ value }) => Effect.succeed(`pong:${value}`),
    });
    const serverApp = HttpRouter.toWebHandler(
      Layer.mergeAll(
        Layer.mergeAll(
          RpcServer.layerHttp({ group: TestGroup, path: "/rpc", protocol: "http" }),
          RpcServer.layerHttp({ group: TestGroup, path: "/ignored/rpc", protocol: "http" }),
        ).pipe(Layer.provide(Layer.merge(serverHandlers, RpcSerialization.layerNdjson))),
        layer(rec.telemetry),
      ),
    );

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const bodyText = readBodyText(init?.body);
      captured.push({ url, headers, bodyText, redirect: init?.redirect as RedirectMode | undefined });
      return serverApp.handler(
        new Request(url, {
          method: init?.method ?? "POST",
          headers,
          ...(bodyText === "" ? {} : { body: bodyText }),
        }),
      );
    }) as typeof fetch;

    try {
      const ref = createTelemetryRef();
      let recording = false;
      let killed = false;
      const allowedOrigins = ["https://api.example.test"];
      const ignoredPaths = ["/ignored"];

      const runPing = (url: string, extraHeaders?: Record<string, string>) => {
        const proto = rpcProtocolHttpLayer(ref, {
          url,
          propagatorFields: ["x-custom-trace"],
          ...(extraHeaders === undefined
            ? {}
            : {
                transformClient: (c) =>
                  HttpClient.mapRequest(c, (req) => HttpClientRequest.setHeaders(req, extraHeaders)),
              }),
          fetch: mockFetch,
        });
        return Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* RpcClient.make(TestGroup);
              return yield* client.Ping({ value: "hi" });
            }).pipe(Effect.provide(Layer.merge(clientLayer(ref), proto))),
          ),
        );
      };

      const lastCall = () => {
        const call = captured.at(-1);
        assert.ok(call !== undefined);
        return call;
      };

      // 1. Before setup (dark): pre-existing traceparent and custom propagator header stripped, no body trace fields.
      assert.equal(
        await runPing("https://api.example.test/rpc", {
          traceparent: "00-11111111111111111111111111111111-1111111111111111-01",
          "x-custom-trace": "stale-custom",
        }),
        "pong:hi",
      );
      {
        const call = lastCall();
        assert.equal(call.headers.get("traceparent"), null);
        assert.equal(call.headers.get("b3"), null);
        assert.equal(call.headers.get("x-custom-trace"), null);
        assert.equal(call.redirect, "error", "browser rpcProtocolHttpLayer defaults to redirect: error");
        const parsed = JSON.parse(call.bodyText.trim()) as Record<string, unknown>;
        assert.equal(parsed.traceId, undefined);
        assert.equal(parsed.spanId, undefined);
        assert.equal(parsed.sampled, undefined);
      }

      // Attach browser PropagationConfig with custom propagator support.
      const customPropagator: TextMapPropagator = {
        inject(ctx: OtelContext, carrier: unknown, setter: TextMapSetter<unknown>) {
          rec.telemetry.propagator.inject(ctx, carrier, setter);
          const sc = trace.getSpanContext(ctx);
          if (sc !== undefined) setter.set(carrier, "x-custom-trace", `${sc.traceId}/${sc.spanId}`);
        },
        extract(ctx: OtelContext, carrier: unknown, getter: TextMapGetter<unknown>) {
          return rec.telemetry.propagator.extract(ctx, carrier, getter);
        },
        fields() {
          return [...rec.telemetry.propagator.fields(), "x-custom-trace"];
        },
      };
      const browserTelemetry: Telemetry = Object.create(rec.telemetry, {
        propagator: { value: customPropagator, enumerable: true },
      });
      attachPropagation(browserTelemetry, {
        runtime: "browser",
        isRecording: () => recording && !killed,
        shouldPropagate: (u) => matchOriginWithWs(u, allowedOrigins),
        isIgnored: (u) => ignoredPaths.some((p) => u.pathname.startsWith(p)),
        fetch: mockFetch,
      });
      ref.set(browserTelemetry);

      // 2. Pending consent (recording = false): zero trace headers, zero body trace fields.
      await runPing("https://api.example.test/rpc", {
        traceparent: "00-22222222222222222222222222222222-2222222222222222-01",
        "x-custom-trace": "stale",
      });
      {
        const call = lastCall();
        assert.equal(call.headers.get("traceparent"), null);
        assert.equal(call.headers.get("x-custom-trace"), null);
        assert.equal(call.headers.get("b3"), null);
        const parsed = JSON.parse(call.bodyText.trim()) as Record<string, unknown>;
        assert.equal(parsed.traceId, undefined);
        assert.equal(parsed.spanId, undefined);
        assert.equal(parsed.sampled, undefined);
      }

      // 3. Granted consent + allowed origin: single carrier (headers only, no b3, no body fields)
      //    with direct parent ancestry RPC client -> HttpClient -> server.
      recording = true;
      const beforeSpanCount = rec.spans().length;
      await runPing("https://api.example.test/rpc");
      {
        const call = lastCall();
        const tp = call.headers.get("traceparent");
        assert.ok(tp?.startsWith("00-"), `expected traceparent, got ${tp}`);
        assert.ok(call.headers.get("x-custom-trace") !== null, "expected custom propagator header");
        assert.equal(call.headers.get("b3"), null, "Effect b3 must never be emitted");
        const parsed = JSON.parse(call.bodyText.trim()) as Record<string, unknown>;
        assert.equal(parsed.traceId, undefined, "HTTP RPC body must not contain traceId");
        assert.equal(parsed.spanId, undefined, "HTTP RPC body must not contain spanId");
        assert.equal(parsed.sampled, undefined, "HTTP RPC body must not contain sampled");

        const newSpans = rec.spans().slice(beforeSpanCount);
        const rpcClientSpan = newSpans.find((s) => s.kind === SpanKind.CLIENT && s.name.includes("Ping"));
        const httpClientSpan = newSpans.find(
          (s) => s.kind === SpanKind.CLIENT && s.attributes["http.request.method"] === "POST",
        );
        const httpServerSpan = newSpans.find(
          (s) => s.kind === SpanKind.SERVER && s.attributes["http.request.method"] === "POST",
        );
        const rpcServerSpan = newSpans.find((s) => s.kind === SpanKind.SERVER && s.name.includes("Ping"));
        assert.ok(
          rpcClientSpan && httpClientSpan && httpServerSpan && rpcServerSpan,
          "expected RPC client -> HTTP client -> HTTP server -> RPC server span chain",
        );
        assert.equal(httpClientSpan.parentSpanContext?.spanId, rpcClientSpan.spanContext().spanId);
        assert.equal(httpServerSpan.spanContext().traceId, rpcClientSpan.spanContext().traceId);
        assert.equal(httpServerSpan.parentSpanContext?.spanId, httpClientSpan.spanContext().spanId);
        assert.equal(rpcServerSpan.spanContext().traceId, rpcClientSpan.spanContext().traceId);
        assert.equal(rpcServerSpan.parentSpanContext?.spanId, httpServerSpan.spanContext().spanId);
      }

      // 4. Unapproved origin: headers stripped, body stripped.
      await runPing("https://thirdparty.other.test/rpc");
      {
        const call = lastCall();
        assert.equal(call.headers.get("traceparent"), null);
        assert.equal(call.headers.get("x-custom-trace"), null);
        assert.equal(call.headers.get("b3"), null);
      }

      // 5. Ignored path on allowed origin: headers stripped.
      await runPing("https://api.example.test/ignored/rpc");
      {
        const call = lastCall();
        assert.equal(call.headers.get("traceparent"), null);
        assert.equal(call.headers.get("x-custom-trace"), null);
      }

      // 6. Killed (remote kill switch): headers stripped.
      killed = true;
      await runPing("https://api.example.test/rpc");
      {
        const call = lastCall();
        assert.equal(call.headers.get("traceparent"), null);
        assert.equal(call.headers.get("x-custom-trace"), null);
      }

      // 7. Revoked consent: headers stripped.
      killed = false;
      recording = false;
      await runPing("https://api.example.test/rpc");
      {
        const call = lastCall();
        assert.equal(call.headers.get("traceparent"), null);
        assert.equal(call.headers.get("x-custom-trace"), null);
      }
    } finally {
      await serverApp.dispose();
    }
  }));

test("batched HTTP RPC strips body trace fields while preserving RpcClient.batch withBatchSpan links", () =>
  withRecorder(async (rec) => {
    const capturedBodies: string[] = [];
    const capturedHeaders: Headers[] = [];

    const serverHandlers = TestGroup.toLayer({
      Ping: ({ value }) => Effect.succeed(`pong:${value}`),
    });
    const serverApp = HttpRouter.toWebHandler(
      Layer.mergeAll(
        RpcServer.layerHttp({ group: TestGroup, path: "/rpc", protocol: "http" }).pipe(
          Layer.provide(Layer.merge(serverHandlers, RpcSerialization.layerJson)),
        ),
        layer(rec.telemetry),
      ),
    );

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const bodyText = readBodyText(init?.body);
      capturedBodies.push(bodyText);
      capturedHeaders.push(headers);
      return serverApp.handler(new Request(url, { method: init?.method ?? "POST", headers, body: bodyText }));
    }) as typeof fetch;

    try {
      const proto = rpcProtocolHttpLayer(rec.telemetry, {
        url: "https://api.example.test/rpc",
        batch: { window: "50 millis", maxSize: 2 },
        serialization: RpcSerialization.layerJson,
        fetch: mockFetch,
      });

      const results = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* RpcClient.make(TestGroup);
            return yield* Effect.all([client.Ping({ value: "a" }), client.Ping({ value: "b" })], {
              concurrency: 2,
            });
          }).pipe(Effect.provide(Layer.merge(clientLayer(rec.telemetry), proto))),
        ),
      );
      assert.deepEqual(results, ["pong:a", "pong:b"]);
      assert.equal(capturedBodies.length, 1, "expected 1 batched HTTP POST");
      assert.ok(capturedHeaders[0]?.get("traceparent") !== null);
      assert.equal(capturedHeaders[0]?.get("b3"), null);

      const batchPayload = JSON.parse(capturedBodies[0] as string) as Array<Record<string, unknown>>;
      assert.equal(batchPayload.length, 2);
      for (const req of batchPayload) {
        assert.equal(req.traceId, undefined, "batched HTTP RPC body must strip traceId");
        assert.equal(req.spanId, undefined, "batched HTTP RPC body must strip spanId");
        assert.equal(req.sampled, undefined, "batched HTTP RPC body must strip sampled");
      }

      const batchSpan = rec.spans().find((s) => s.name === "RpcClient.batch");
      const rpcClientSpans = rec.spans().filter((s) => s.kind === SpanKind.CLIENT && s.name.includes("Ping"));
      assert.ok(batchSpan !== undefined, "expected RpcClient.batch span");
      assert.equal(rpcClientSpans.length, 2);
      assert.equal(batchSpan.links.length, 2, "RpcClient.batch must link to both RPC client spans");
      const linkedIds = new Set(batchSpan.links.map((l) => l.context.spanId));
      for (const s of rpcClientSpans) {
        assert.ok(linkedIds.has(s.spanContext().spanId));
      }
    } finally {
      await serverApp.dispose();
    }
  }));

test("server runtime hop-by-hop redirect validation strips trace and auth headers on disallowed cross-origin 307 and same-origin ignored hops", () =>
  withRecorder(async (rec) => {
    const hops: Array<{
      readonly url: string;
      readonly method: string;
      readonly headers: Headers;
      readonly body: unknown;
      readonly redirect: RedirectMode | undefined;
    }> = [];

    let recording = true;
    const allowedOrigins = ["https://api.example.test", "https://api2.example.test"];
    const serverTelemetry: Telemetry = Object.create(rec.telemetry);
    attachPropagation(serverTelemetry, {
      runtime: "server",
      isRecording: () => recording,
      shouldPropagate: (u) => allowedOrigins.includes(u.origin),
      isIgnored: (u) => u.pathname.startsWith("/ignored"),
    });

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      const headers = new Headers(init?.headers);
      hops.push({
        url,
        method: init?.method ?? "GET",
        headers,
        body: init?.body,
        redirect: init?.redirect as RedirectMode | undefined,
      });
      if (url === "https://api.example.test/start") {
        return new Response(null, { status: 307, headers: { location: "https://evil.other.test/final" } });
      }
      if (url === "https://api.example.test/to-ignored") {
        return new Response(null, { status: 302, headers: { location: "/ignored/target" } });
      }
      if (url === "https://api.example.test/to-allowed") {
        return new Response(null, { status: 307, headers: { location: "https://api2.example.test/ok" } });
      }
      if (url === "https://api.example.test/loop") {
        return new Response(null, { status: 302, headers: { location: "https://api.example.test/loop" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const httpLayer = Layer.merge(
      clientLayer(serverTelemetry),
      httpClientLayer(serverTelemetry, { fetch: mockFetch, maxRedirects: 2 }),
    );

    // 1. Cross-origin 307 to disallowed origin strips traceparent, authorization, cookie; keeps method & body.
    hops.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const req = HttpClientRequest.post("https://api.example.test/start").pipe(
          HttpClientRequest.setHeaders({ authorization: "Bearer s3cr3t", cookie: "sid=1" }),
          HttpClientRequest.bodyText("payload"),
        );
        const res = yield* client.execute(req);
        assert.equal(yield* res.text, "ok");
      }).pipe(Effect.provide(httpLayer)),
    );
    assert.equal(hops.length, 2);
    assert.equal(hops[0]?.redirect, "manual");
    assert.ok(hops[0]?.headers.get("traceparent") !== null);
    assert.equal(hops[0]?.headers.get("authorization"), "Bearer s3cr3t");
    assert.equal(hops[1]?.url, "https://evil.other.test/final");
    assert.equal(hops[1]?.method, "POST");
    assert.equal(hops[1]?.headers.get("traceparent"), null, "disallowed redirect hop must strip traceparent");
    assert.equal(hops[1]?.headers.get("authorization"), null, "cross-origin hop must strip authorization");
    assert.equal(hops[1]?.headers.get("cookie"), null, "cross-origin hop must strip cookie");

    // 2. Same-origin 302 on POST to ignored path converts to GET, drops body, and strips traceparent.
    hops.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const req = HttpClientRequest.post("https://api.example.test/to-ignored").pipe(
          HttpClientRequest.bodyText("payload"),
        );
        const res = yield* client.execute(req);
        assert.equal(yield* res.text, "ok");
      }).pipe(Effect.provide(httpLayer)),
    );
    assert.equal(hops.length, 2);
    assert.equal(hops[1]?.method, "GET");
    assert.equal(hops[1]?.body, undefined);
    assert.equal(hops[1]?.headers.get("traceparent"), null);

    // 3. Allowed redirect hop re-injects traceparent.
    hops.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.get("https://api.example.test/to-allowed");
        assert.equal(yield* res.text, "ok");
      }).pipe(Effect.provide(httpLayer)),
    );
    assert.equal(hops.length, 2);
    assert.ok(hops[1]?.headers.get("traceparent") !== null);

    // 4. Exceeding maxRedirects fails cleanly with TransportError.
    const loopExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        return yield* client.get("https://api.example.test/loop");
      }).pipe(Effect.provide(httpLayer)),
    );
    assert.ok(Exit.isFailure(loopExit));

    // 5. Non-replayable ReadableStream body on 307 fails cleanly instead of hanging or leaking.
    const streamExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("chunk"));
            controller.close();
          },
        });
        const req = HttpClientRequest.post("https://api.example.test/start").pipe(
          HttpClientRequest.setBody(HttpBody.raw(body)),
        );
        return yield* client.execute(req);
      }).pipe(Effect.provide(httpLayer)),
    );
    assert.ok(Exit.isFailure(streamExit));

    // 6. Revoking recording mid-redirect strips headers on second hop.
    hops.length = 0;
    const revokingFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const res = await mockFetch(input, init);
      recording = false;
      return res;
    }) as typeof fetch;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.get("https://api.example.test/to-allowed");
        assert.equal(yield* res.text, "ok");
      }).pipe(
        Effect.provide(
          Layer.merge(
            clientLayer(serverTelemetry),
            httpClientLayer(serverTelemetry, { fetch: revokingFetch }),
          ),
        ),
      ),
    );
    assert.equal(hops.length, 2);
    assert.ok(hops[0]?.headers.get("traceparent") !== null);
    assert.equal(hops[1]?.headers.get("traceparent"), null);
  }));

test("browser generic httpClientLayer keeps redirect: follow by default and supports opt-in redirect: error", () =>
  withRecorder(async (rec) => {
    const seenRedirects: Array<RedirectMode | undefined> = [];
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      seenRedirects.push(init?.redirect as RedirectMode | undefined);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const browserTelemetry: Telemetry = Object.create(rec.telemetry);
    attachPropagation(browserTelemetry, {
      runtime: "browser",
      isRecording: () => true,
      shouldPropagate: () => true,
      isIgnored: () => false,
      fetch: mockFetch,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        yield* client.get("https://api.example.test/page");
      }).pipe(Effect.provide(Layer.merge(clientLayer(browserTelemetry), httpClientLayer(browserTelemetry)))),
    );
    assert.notEqual(seenRedirects[0], "manual");
    assert.equal(seenRedirects[0], undefined);

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        yield* client.get("https://api.example.test/page");
      }).pipe(
        Effect.provide(
          Layer.merge(
            clientLayer(browserTelemetry),
            httpClientLayer(browserTelemetry, { redirect: "error" }),
          ),
        ),
      ),
    );
    assert.equal(seenRedirects[1], "error");
  }));

test("react-native runtime invokes PropagationConfig.fetch (depth-guarded untracedFetch) without duplicate XHR spans", () =>
  withRecorder(async (rec) => {
    let fetchDepth = 0;
    let duplicateXhrSpans = 0;
    const seenHeaders: Headers[] = [];

    const rawFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      // Simulate RN whatwg-fetch running over XHR: XHR patch suppresses span when depth > 0.
      if (fetchDepth === 0) duplicateXhrSpans++;
      seenHeaders.push(new Headers(init?.headers));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const untracedFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchDepth++;
      try {
        return await rawFetch(input, init);
      } finally {
        fetchDepth--;
      }
    }) as typeof fetch;

    const rnTelemetry: Telemetry = Object.create(rec.telemetry);
    attachPropagation(rnTelemetry, {
      runtime: "react-native",
      isRecording: () => true,
      shouldPropagate: (u) => u.origin === "https://api.example.test",
      isIgnored: () => false,
      fetch: untracedFetch,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.get("https://api.example.test/rn");
        assert.equal(yield* res.text, "ok");
      }).pipe(Effect.provide(Layer.merge(clientLayer(rnTelemetry), httpClientLayer(rnTelemetry)))),
    );

    assert.equal(duplicateXhrSpans, 0, "RN untracedFetch depth guard must prevent duplicate XHR spans");
    assert.equal(fetchDepth, 0);
    assert.ok(seenHeaders[0]?.get("traceparent") !== null);
    assert.equal(seenHeaders[0]?.get("b3"), null);
    assert.equal(rec.spans().filter((s) => s.kind === SpanKind.CLIENT).length, 1);
  }));

test("webSocketConstructorLayer gates WS RPC frames synchronously at ws.send() including consent revocation while queued on latch.whenOpen", () =>
  withRecorder(async (rec) => {
    const ref = createTelemetryRef();
    let recording = false;
    const allowedOrigins = ["https://api.example.test"];

    const browserTelemetry: Telemetry = Object.create(rec.telemetry);
    attachPropagation(browserTelemetry, {
      runtime: "browser",
      isRecording: () => recording,
      shouldPropagate: (u) => matchOriginWithWs(u, allowedOrigins),
      isIgnored: (u) => u.pathname.startsWith("/ignored"),
    });

    const runWsCall = async (
      wsUrl: string,
      opts: {
        readonly serialization?: Layer.Layer<RpcSerialization.RpcSerialization>;
        readonly beforeOpen?: () => void;
      } = {},
    ): Promise<Record<string, unknown>> => {
      const fake = makeFakeWebSocket();
      const wsLayer = webSocketConstructorLayer(ref, {
        webSocketConstructor: () => fake.ws,
      });
      const socketLayer = Socket.layerWebSocket(wsUrl).pipe(Layer.provide(wsLayer));
      const protocolLayer = RpcClient.layerProtocolSocket({
        pingInterval: "60 seconds",
      }).pipe(Layer.provide(Layer.merge(socketLayer, opts.serialization ?? RpcSerialization.layerJson)));

      let sentPayload: Record<string, unknown> | undefined;

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* RpcClient.make(TestGroup);
            const fiber = yield* Effect.forkChild(client.Ping({ value: "ws-hi" }));
            // Yield so RpcClient encodes the Request and Socket suspends on latch.whenOpen.
            yield* Effect.sleep("20 millis");
            opts.beforeOpen?.();
            fake.open();
            // Wait for the queued frame to flush to fake.ws.send().
            for (let i = 0; i < 20 && fake.sent.length === 0; i++) {
              yield* Effect.sleep("5 millis");
            }
            assert.ok(fake.sent.length >= 1, "expected at least one WS frame sent");
            const raw = String(fake.sent[0]).trim();
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            sentPayload = parsed;
            const exitFrame = JSON.stringify({
              _tag: "Exit",
              requestId: parsed.id,
              exit: { _tag: "Success", value: "ws-pong" },
            });
            fake.receive(opts.serialization === RpcSerialization.layerNdjson ? `${exitFrame}\n` : exitFrame);
            const result = yield* Fiber.join(fiber);
            assert.equal(result, "ws-pong");
          }).pipe(Effect.provide(Layer.merge(clientLayer(ref), protocolLayer))),
        ),
      );
      return sentPayload as Record<string, unknown>;
    };

    // 1. Before setup (dark): trace fields stripped.
    const darkFrame = await runWsCall("wss://api.example.test/channel");
    assert.equal(darkFrame.traceId, undefined);
    assert.equal(darkFrame.spanId, undefined);
    assert.equal(darkFrame.sampled, undefined);

    // 2. Pending consent: trace fields stripped.
    ref.set(browserTelemetry);
    recording = false;
    const pendingFrame = await runWsCall("wss://api.example.test/channel");
    assert.equal(pendingFrame.traceId, undefined);
    assert.equal(pendingFrame.spanId, undefined);
    assert.equal(pendingFrame.sampled, undefined);

    // 3. Granted consent + allowed wss: origin (matching https:): trace fields preserved!
    recording = true;
    const grantedFrame = await runWsCall("wss://api.example.test/channel");
    assert.equal(typeof grantedFrame.traceId, "string");
    assert.equal(typeof grantedFrame.spanId, "string");
    assert.equal(grantedFrame.sampled, true);

    // 4. Revoked consent WHILE queued awaiting socket open (before latch.whenOpen resumes):
    //    trace fields MUST be scrubbed synchronously at ws.send()!
    recording = true;
    const revokedWhileQueued = await runWsCall("wss://api.example.test/channel", {
      beforeOpen: () => {
        recording = false;
      },
    });
    assert.equal(revokedWhileQueued.traceId, undefined, "revocation while queued must strip traceId");
    assert.equal(revokedWhileQueued.spanId, undefined, "revocation while queued must strip spanId");
    assert.equal(revokedWhileQueued.sampled, undefined, "revocation while queued must strip sampled");

    // 5. NDJSON framing with revoked/disallowed origin strips trace fields cleanly.
    recording = true;
    const disallowedWsScheme = await runWsCall("ws://api.example.test/channel", {
      serialization: RpcSerialization.layerNdjson,
    });
    assert.equal(disallowedWsScheme.traceId, undefined, "https: allowlist must reject ws: downgrade");
    assert.equal(disallowedWsScheme.spanId, undefined);
    assert.equal(disallowedWsScheme.sampled, undefined);

    // 6. Disallowed third-party wss: origin: stripped.
    const thirdPartyWss = await runWsCall("wss://evil.other.test/channel");
    assert.equal(thirdPartyWss.traceId, undefined);
    assert.equal(thirdPartyWss.spanId, undefined);
    assert.equal(thirdPartyWss.sampled, undefined);
  }));

test("gateSocketRpcProtocol strips envelope trace fields at Protocol.send before serialization (binary-safe)", () =>
  withRecorder(async (rec) => {
    let recording = false;
    const browserTelemetry: Telemetry = Object.create(rec.telemetry);
    attachPropagation(browserTelemetry, {
      runtime: "browser",
      isRecording: () => recording,
      shouldPropagate: (u) => matchOriginWithWs(u, ["https://api.example.test"]),
      isIgnored: () => false,
    });

    const sentRequests: Array<Record<string, unknown>> = [];
    const baseProtocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.Protocol.make((writeResponse) =>
        Effect.succeed({
          send: (clientId, request) => {
            sentRequests.push(request as unknown as Record<string, unknown>);
            if (request._tag === "Request") {
              return writeResponse(clientId, {
                _tag: "Exit",
                requestId: request.id,
                exit: { _tag: "Success", value: "ok" },
              });
            }
            return Effect.void;
          },
          supportsAck: true,
          supportsTransferables: false,
          codecFor: RpcSerialization.json.codecFor,
        }),
      ),
    );

    const gatedProtocol = gateSocketRpcProtocol(baseProtocol, browserTelemetry, {
      url: "wss://api.example.test/bin",
    });

    // Blocked (recording = false)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(TestGroup);
          assert.equal(yield* client.Ping({ value: "1" }), "ok");
        }).pipe(Effect.provide(Layer.merge(clientLayer(browserTelemetry), gatedProtocol))),
      ),
    );
    assert.equal(sentRequests[0]?.traceId, undefined);
    assert.equal(sentRequests[0]?.spanId, undefined);
    assert.equal(sentRequests[0]?.sampled, undefined);

    // Allowed (recording = true)
    recording = true;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(TestGroup);
          assert.equal(yield* client.Ping({ value: "2" }), "ok");
        }).pipe(Effect.provide(Layer.merge(clientLayer(browserTelemetry), gatedProtocol))),
      ),
    );
    assert.equal(typeof sentRequests[1]?.traceId, "string");
    assert.equal(typeof sentRequests[1]?.spanId, "string");
    assert.equal(sentRequests[1]?.sampled, true);
  }));

test("httpClientLayer honors Tracer.DisablePropagation, References.TracerEnabled=false, and HttpClient.TracerDisabledWhen", () =>
  withRecorder(async (rec) => {
    const seen: Array<{ readonly url: string; readonly headers: Headers }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const httpLayer = Layer.merge(
      clientLayer(rec.telemetry),
      httpClientLayer(rec.telemetry, { fetch: mockFetch }),
    );
    const staleHeaders = {
      traceparent: "00-11111111111111111111111111111111-1111111111111111-01",
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const makeReq = (url: string) =>
          HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(staleHeaders));

        // 1. Tracer.DisablePropagation = true: strips stale traceparent and skips injection.
        yield* client
          .execute(makeReq("https://api.example.test/disabled-prop"))
          .pipe(Effect.provideService(Tracer.DisablePropagation, true));

        // 2. References.TracerEnabled = false: strips stale traceparent and skips injection.
        yield* client
          .execute(makeReq("https://api.example.test/tracer-off"))
          .pipe(Effect.withTracerEnabled(false));

        // 3. HttpClient.TracerDisabledWhen matching request: skips injection; non-matching injects.
        yield* client
          .execute(makeReq("https://api.example.test/no-trace"))
          .pipe(Effect.provideService(HttpClient.TracerDisabledWhen, (req) => req.url.includes("/no-trace")));
        yield* client
          .execute(makeReq("https://api.example.test/yes-trace"))
          .pipe(Effect.provideService(HttpClient.TracerDisabledWhen, (req) => req.url.includes("/no-trace")));
      }).pipe(Effect.withSpan("caller"), Effect.provide(httpLayer)),
    );

    assert.equal(seen.length, 4);
    assert.equal(seen[0]?.headers.get("traceparent"), null, "DisablePropagation must suppress traceparent");
    assert.equal(seen[1]?.headers.get("traceparent"), null, "TracerEnabled=false must suppress traceparent");
    assert.equal(seen[2]?.headers.get("traceparent"), null, "TracerDisabledWhen must suppress traceparent");
    assert.ok(seen[3]?.headers.get("traceparent")?.startsWith("00-"), "non-matching request must inject");
  }));

test("server redirect loop strips custom propagator headers seen on earlier hops when ref clears or propagator swaps mid-redirect", () =>
  withRecorder(async (rec) => {
    const customPropagator: TextMapPropagator = {
      inject(ctx: OtelContext, carrier: unknown, setter: TextMapSetter<unknown>) {
        rec.telemetry.propagator.inject(ctx, carrier, setter);
        const sc = trace.getSpanContext(ctx);
        if (sc !== undefined) setter.set(carrier, "x-custom-trace", `${sc.traceId}/${sc.spanId}`);
      },
      extract(ctx: OtelContext, carrier: unknown, getter: TextMapGetter<unknown>) {
        return rec.telemetry.propagator.extract(ctx, carrier, getter);
      },
      fields() {
        return [...rec.telemetry.propagator.fields(), "x-custom-trace"];
      },
    };
    const customTelemetry: Telemetry = Object.create(rec.telemetry, {
      propagator: { value: customPropagator, enumerable: true },
    });
    attachPropagation(customTelemetry, {
      runtime: "server",
      isRecording: () => true,
      shouldPropagate: () => true,
      isIgnored: () => false,
    });

    const ref = createTelemetryRef(customTelemetry);
    const hops: Array<{ readonly url: string; readonly headers: Headers }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      hops.push({ url, headers: new Headers(init?.headers) });
      if (url === "https://api.example.test/hop0") {
        // Clear ref between hop 0 and hop 1 (without propagatorFields configured on httpClientLayer).
        ref.set(undefined);
        return new Response(null, { status: 307, headers: { location: "https://api.example.test/hop1" } });
      }
      return new Response("done", { status: 200 });
    }) as typeof fetch;

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.get("https://api.example.test/hop0");
        assert.equal(yield* res.text, "done");
      }).pipe(
        Effect.withSpan("redirect.swap"),
        Effect.provide(Layer.merge(clientLayer(ref), httpClientLayer(ref, { fetch: mockFetch }))),
      ),
    );

    assert.equal(hops.length, 2);
    assert.ok(hops[0]?.headers.get("traceparent") !== null);
    assert.ok(hops[0]?.headers.get("x-custom-trace") !== null);
    assert.equal(hops[1]?.headers.get("traceparent"), null, "hop 1 must strip traceparent after ref clears");
    assert.equal(
      hops[1]?.headers.get("x-custom-trace"),
      null,
      "hop 1 must strip custom propagator header previously seen on hop 0",
    );
  }));

test("httpClientLayer honors Layer-provided TracerDisabledWhen, evaluates it once per request, sees mapRequest changes, and re-evaluates on redirect hops", () =>
  withRecorder(async (rec) => {
    const seen: Array<{ readonly url: string; readonly headers: Headers }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url === "https://api.example.test/start") {
        return new Response(null, { status: 302, headers: { location: "/no-trace" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    let layerPredCalls = 0;
    const layerPred = (req: HttpClientRequest.HttpClientRequest): boolean => {
      layerPredCalls++;
      return req.url.includes("/no-trace") || req.headers["x-skip-trace"] === "1";
    };

    const layerProvidedHttp = httpClientLayer(rec.telemetry, { fetch: mockFetch }).pipe(
      Layer.provide(Layer.succeed(HttpClient.TracerDisabledWhen, layerPred)),
    );

    // 1. Layer-provided TracerDisabledWhen suppresses traceparent and is called exactly ONCE per request.
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        yield* client.get("https://api.example.test/no-trace");
      }).pipe(
        Effect.withSpan("caller"),
        Effect.provide(Layer.merge(clientLayer(rec.telemetry), layerProvidedHttp)),
      ),
    );
    assert.equal(
      seen[0]?.headers.get("traceparent"),
      null,
      "Layer-provided TracerDisabledWhen must suppress",
    );
    assert.equal(layerPredCalls, 1, "TracerDisabledWhen must be evaluated once per non-redirecting request");

    // 2. TracerDisabledWhen sees requests modified by HttpClient.mapRequest (evaluated once).
    layerPredCalls = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest((req) =>
            req.pipe(
              HttpClientRequest.prependUrl("https://api.example.test"),
              HttpClientRequest.setHeader("x-skip-trace", "1"),
            ),
          ),
        );
        yield* client.get("/mapped");
      }).pipe(
        Effect.withSpan("caller"),
        Effect.provide(Layer.merge(clientLayer(rec.telemetry), layerProvidedHttp)),
      ),
    );
    assert.equal(
      seen[1]?.headers.get("traceparent"),
      null,
      "mapRequest header must be visible to TracerDisabledWhen",
    );
    assert.equal(layerPredCalls, 1, "mapped request must evaluate TracerDisabledWhen exactly once");

    // 3. Same-origin server redirect /start -> /no-trace injects on hop 0 and strips on hop 1.
    layerPredCalls = 0;
    seen.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.get("https://api.example.test/start");
        assert.equal(yield* res.text, "ok");
      }).pipe(
        Effect.withSpan("caller"),
        Effect.provide(Layer.merge(clientLayer(rec.telemetry), layerProvidedHttp)),
      ),
    );
    assert.equal(seen.length, 2);
    assert.ok(
      seen[0]?.headers.get("traceparent")?.startsWith("00-"),
      "hop 0 (/start) must carry traceparent",
    );
    assert.equal(seen[1]?.url, "https://api.example.test/no-trace");
    assert.equal(seen[1]?.headers.get("traceparent"), null, "hop 1 (/no-trace) must strip traceparent");
    assert.equal(layerPredCalls, 2, "TracerDisabledWhen must run once for hop 0 and once for hop 1");

    // 4. Effect.provideService(TracerDisabledWhen) overrides layer predicate and is also evaluated once.
    let fiberPredCalls = 0;
    seen.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        yield* client.get("https://api.example.test/no-trace");
      }).pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => {
          fiberPredCalls++;
          return false;
        }),
        Effect.withSpan("caller"),
        Effect.provide(Layer.merge(clientLayer(rec.telemetry), layerProvidedHttp)),
      ),
    );
    assert.ok(seen[0]?.headers.get("traceparent")?.startsWith("00-"), "fiber override must win over layer");
    assert.equal(fiberPredCalls, 1, "fiber TracerDisabledWhen must be evaluated once per request");

    // 5. Server redirect preserves Effect request.body for TracerDisabledWhen on 307 (retained)
    //    and resets it to Empty on 303 (dropped).
    const bodyHops: Array<{
      readonly url: string;
      readonly method: string;
      readonly headers: Headers;
      readonly bodyText: string;
    }> = [];
    const seenBodyTags: Array<{ readonly url: string; readonly tag: string }> = [];
    const redirectFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      bodyHops.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        bodyText: readBodyText(init?.body),
      });
      if (url === "https://api.example.test/post-307") {
        return new Response(null, { status: 307, headers: { location: "/sink" } });
      }
      if (url === "https://api.example.test/post-303") {
        return new Response(null, { status: 303, headers: { location: "/sink" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const bodyPred = (req: HttpClientRequest.HttpClientRequest): boolean => {
      seenBodyTags.push({ url: req.url, tag: req.body._tag });
      return req.url.includes("/sink") && req.body._tag !== "Empty";
    };
    const redirectLayer = Layer.merge(
      clientLayer(rec.telemetry),
      httpClientLayer(rec.telemetry, { fetch: redirectFetch }).pipe(
        Layer.provide(Layer.succeed(HttpClient.TracerDisabledWhen, bodyPred)),
      ),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const post307 = HttpClientRequest.post("https://api.example.test/post-307").pipe(
          HttpClientRequest.bodyText("payload-307"),
        );
        const res307 = yield* client.execute(post307);
        assert.equal(yield* res307.text, "ok");

        const post303 = HttpClientRequest.post("https://api.example.test/post-303").pipe(
          HttpClientRequest.bodyText("payload-303"),
        );
        const res303 = yield* client.execute(post303);
        assert.equal(yield* res303.text, "ok");
      }).pipe(Effect.withSpan("caller"), Effect.provide(redirectLayer)),
    );

    assert.equal(bodyHops.length, 4);
    assert.ok(bodyHops[0]?.headers.get("traceparent")?.startsWith("00-"), "307 hop 0 injects");
    assert.equal(bodyHops[1]?.url, "https://api.example.test/sink");
    assert.equal(bodyHops[1]?.method, "POST");
    assert.equal(bodyHops[1]?.bodyText, "payload-307");
    assert.equal(
      bodyHops[1]?.headers.get("traceparent"),
      null,
      "307 hop 1 retains body so TracerDisabledWhen suppresses traceparent",
    );
    assert.ok(bodyHops[2]?.headers.get("traceparent")?.startsWith("00-"), "303 hop 0 injects");
    assert.equal(bodyHops[3]?.url, "https://api.example.test/sink");
    assert.equal(bodyHops[3]?.method, "GET");
    assert.equal(bodyHops[3]?.bodyText, "");
    assert.ok(
      bodyHops[3]?.headers.get("traceparent")?.startsWith("00-"),
      "303 hop 1 drops body so TracerDisabledWhen sees Empty and allows traceparent",
    );
    assert.deepEqual(seenBodyTags, [
      { url: "https://api.example.test/post-307", tag: "Uint8Array" },
      { url: "https://api.example.test/sink", tag: "Uint8Array" },
      { url: "https://api.example.test/post-303", tag: "Uint8Array" },
      { url: "https://api.example.test/sink", tag: "Empty" },
    ]);
  }));

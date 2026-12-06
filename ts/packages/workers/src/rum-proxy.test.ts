import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRumUpstreamRequest,
  createRumProxy,
  DEFAULT_TRUSTED_EDGE_HEADER,
  isRumProxyPath,
  proxyRum,
} from "./rum-proxy.ts";

const GATEWAY = "http://o11yrum-gateway.o11y-rum.svc.cluster.local:8081";

function cfRequest(url: string, init: RequestInit = {}, cf?: { country?: unknown }): Request {
  const req = new Request(url, init);
  if (cf !== undefined) {
    Object.defineProperty(req, "cf", { value: cf, configurable: true });
  }
  return req;
}

test("isRumProxyPath matches prefix paths and rejects traversal and unrelated paths", () => {
  assert.equal(isRumProxyPath("/_o11y"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/traces"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/logs"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/metrics"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/replay"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/config"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/sourcemaps"), true);
  assert.equal(isRumProxyPath("/_o11y/v1/dsyms"), true);

  assert.equal(isRumProxyPath("/api/rpc"), false);
  assert.equal(isRumProxyPath("/_o11y2/v1/logs"), false);
  assert.equal(isRumProxyPath("/_o11y/../secret"), false);
  assert.equal(isRumProxyPath("//evil.com/_o11y/v1/logs"), false);
  assert.equal(isRumProxyPath("/\\evil.com/_o11y/v1/logs"), false);
  assert.equal(isRumProxyPath("_o11y/v1/logs"), false);

  assert.equal(isRumProxyPath("/v1/rum/replay", "/v1/rum"), true);
  assert.equal(isRumProxyPath("/v1/rum", "/v1/rum/"), true);
  assert.equal(isRumProxyPath("/v1/rum2", "/v1/rum"), false);
});

test("buildRumUpstreamRequest strips spoofed headers and populates trusted-edge secret and request.cf.country", async () => {
  const req = cfRequest(
    "https://api.staging.teeming.io/_o11y/v1/traces?sent_at=123",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        origin: "https://staging.teeming.io",
        authorization: "Bearer user-clerk-jwt",
        cookie: "session=secret",
        forwarded: "for=1.2.3.4",
        "x-forwarded-for": "1.2.3.4",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "http",
        "x-forwarded-prefix": "/admin",
        "x-forwarded-custom": "spoofed",
        "x-real-ip": "1.2.3.4",
        "true-client-ip": "1.2.3.4",
        "cf-connecting-ip": "203.0.113.42",
        "cf-ipcountry": "RU", // spoofed inbound header!
        "cf-ray": "ray-123",
        "x-o11y-edge-secret": "spoofed-secret",
      },
      body: '{"resourceSpans":[]}',
    },
    { country: "us" },
  );

  const upstream = buildRumUpstreamRequest(req, {
    gatewayOrigin: GATEWAY,
    trustedEdge: { secret: "real-hop-secret" },
  });

  assert.equal(upstream.url, `${GATEWAY}/_o11y/v1/traces?sent_at=123`);
  assert.equal(upstream.method, "POST");
  assert.equal(upstream.redirect, "manual");
  assert.equal(upstream.headers.get("content-type"), "application/json");
  assert.equal(upstream.headers.get("content-encoding"), "gzip");
  assert.equal(upstream.headers.get("origin"), "https://staging.teeming.io");
  assert.equal(upstream.headers.get("x-forwarded-for"), "203.0.113.42");
  assert.equal(upstream.headers.get("cf-ipcountry"), "US", "uses authenticated request.cf.country");
  assert.equal(upstream.headers.get(DEFAULT_TRUSTED_EDGE_HEADER), "real-hop-secret");

  for (const forbidden of [
    "authorization",
    "cookie",
    "forwarded",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-forwarded-prefix",
    "x-forwarded-custom",
    "x-real-ip",
    "true-client-ip",
    "cf-connecting-ip",
    "cf-ray",
  ]) {
    assert.equal(upstream.headers.get(forbidden), null, `expected ${forbidden} to be stripped`);
  }
  assert.equal(await upstream.text(), '{"resourceSpans":[]}');
});

test("trustedEdge mode strips spoofed cf-ipcountry when request.cf.country is absent or invalid (XX/T1)", () => {
  for (const cf of [
    undefined,
    {},
    { country: "XX" },
    { country: "T1" },
    { country: "USA" },
    { country: 12 },
  ]) {
    const req = cfRequest(
      "https://api.test/_o11y/v1/logs",
      {
        method: "POST",
        headers: {
          "cf-ipcountry": "DE", // spoofed client header
          "x-custom-edge": "spoofed",
        },
        body: "{}",
      },
      cf,
    );
    const upstream = buildRumUpstreamRequest(req, {
      gatewayOrigin: GATEWAY,
      trustedEdge: { secret: "s3cr3t", header: "X-Custom-Edge" },
    });
    assert.equal(upstream.headers.get("cf-ipcountry"), null);
    assert.equal(upstream.headers.get("x-custom-edge"), "s3cr3t");
  }
});

test("legacy mode without trustedEdge omits secret header and falls back to inbound cf-ipcountry", () => {
  const req = cfRequest("https://api.test/_o11y/v1/logs", {
    method: "POST",
    headers: {
      "cf-ipcountry": "GB",
      "x-o11y-edge-secret": "spoofed",
      "cf-connecting-ip": "198.51.100.7",
    },
    body: "{}",
  });
  const upstream = buildRumUpstreamRequest(req, { gatewayOrigin: GATEWAY });
  assert.equal(upstream.headers.get(DEFAULT_TRUSTED_EDGE_HEADER), null, "spoofed secret stripped");
  assert.equal(upstream.headers.get("cf-ipcountry"), "GB");
  assert.equal(upstream.headers.get("x-forwarded-for"), "198.51.100.7");
});

test("authorization is preserved only on POST to sourcemaps and dsyms", () => {
  const postMaps = buildRumUpstreamRequest(
    new Request("https://api.test/_o11y/v1/sourcemaps?service=web", {
      method: "POST",
      headers: { authorization: "Bearer upload-tok" },
      body: "{}",
    }),
    { gatewayOrigin: GATEWAY },
  );
  assert.equal(postMaps.headers.get("authorization"), "Bearer upload-tok");

  const postDsyms = buildRumUpstreamRequest(
    new Request("https://api.test/_o11y/v1/dsyms?service=ios", {
      method: "POST",
      headers: { authorization: "Bearer dsym-tok" },
      body: "bytes",
    }),
    { gatewayOrigin: GATEWAY },
  );
  assert.equal(postDsyms.headers.get("authorization"), "Bearer dsym-tok");

  const getMaps = buildRumUpstreamRequest(
    new Request("https://api.test/_o11y/v1/sourcemaps", {
      method: "GET",
      headers: { authorization: "Bearer nope" },
    }),
    { gatewayOrigin: GATEWAY },
  );
  assert.equal(getMaps.headers.get("authorization"), null);

  const postReplay = buildRumUpstreamRequest(
    new Request("https://api.test/_o11y/v1/replay", {
      method: "POST",
      headers: { authorization: "Bearer nope" },
      body: "{}",
    }),
    { gatewayOrigin: GATEWAY },
  );
  assert.equal(postReplay.headers.get("authorization"), null);
});

test("createRumProxy and proxyRum handle OPTIONS preflight, invalid paths, missing fetch, and upstream errors", async () => {
  // OPTIONS preflight preserved end-to-end with trustedEdge header.
  let seen: Request | undefined;
  const proxy = createRumProxy({
    gatewayOrigin: GATEWAY,
    trustedEdge: { secret: "edge-key" },
    fetch: async (req) => {
      seen = req;
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "https://app.test",
          "access-control-allow-methods": "POST, OPTIONS",
        },
      });
    },
  });

  const preflight = await proxy(
    new Request("https://api.test/_o11y/v1/replay", {
      method: "OPTIONS",
      headers: {
        origin: "https://app.test",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    }),
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.test");
  assert.equal(seen?.method, "OPTIONS");
  assert.equal(seen?.headers.get("origin"), "https://app.test");
  assert.equal(seen?.headers.get(DEFAULT_TRUSTED_EDGE_HEADER), "edge-key");

  // Non-RUM path -> 404 without calling fetch.
  let called = false;
  const badPath = await proxyRum(new Request("https://api.test/api/users"), {
    gatewayOrigin: GATEWAY,
    fetch: async () => {
      called = true;
      return new Response("nope", { status: 200 });
    },
  });
  assert.equal(badPath.status, 404);
  assert.equal(called, false);

  // Scheme-relative paths cannot override gatewayOrigin or leak the edge secret.
  for (const sneaky of [
    "https://api.test//evil.com/_o11y/v1/logs",
    "https://api.test/\\evil.com/_o11y/v1/logs",
  ]) {
    let sneakyCalled = false;
    const sneakyRes = await proxyRum(new Request(sneaky, { method: "POST" }), {
      gatewayOrigin: GATEWAY,
      trustedEdge: { secret: "edge-key" },
      fetch: async () => {
        sneakyCalled = true;
        return new Response("nope", { status: 200 });
      },
    });
    assert.equal(sneakyRes.status, 404);
    assert.equal(sneakyCalled, false);

    // Even calling buildRumUpstreamRequest directly preserves gatewayOrigin's host.
    const direct = buildRumUpstreamRequest(new Request(sneaky, { method: "POST" }), {
      gatewayOrigin: GATEWAY,
      trustedEdge: { secret: "edge-key" },
    });
    assert.equal(new URL(direct.url).origin, new URL(GATEWAY).origin);
  }

  // Missing fetch binding (dev mode) -> 404.
  const noBinding = await proxyRum(new Request("https://api.test/_o11y/v1/logs", { method: "POST" }), {
    gatewayOrigin: GATEWAY,
  });
  assert.equal(noBinding.status, 404);

  // Upstream transport error -> onError called and 502 returned.
  const errors: unknown[] = [];
  const failed = await proxyRum(
    new Request("https://api.test/_o11y/v1/logs", { method: "POST", body: "{}" }),
    {
      gatewayOrigin: GATEWAY,
      fetch: async () => {
        throw new TypeError("tunnel closed");
      },
      onError: (err) => errors.push(err),
    },
  );
  assert.equal(failed.status, 502);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /tunnel closed/);
});

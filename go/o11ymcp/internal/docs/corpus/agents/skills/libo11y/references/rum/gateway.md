# RUM Gateway (`go/o11yrum` / `o11yrum-gateway`)

The RUM gateway accepts browser, extension, and mobile OTLP/HTTP JSON payloads under `/_o11y/v1/*`, enforces origin/token/rate-limit edge checks, drops disallowed attributes, symbolicates error stacks, computes derived RUM metrics from `o11y.rum.view.summary` events, stores session replay segments, serves remote configuration, and forwards clean telemetry to your OTLP collector.

## Install and container image

- Go binary: `go install github.com/libo11y/libo11y/go/o11yrum/cmd/o11yrum-gateway@vX.Y.Z`, pinned to the `go/o11yrum` version the `platforms` tool reports.
- Container image: `ghcr.io/libo11y/o11yrum-gateway` (distroless static, numeric UID/GID `65532`, read-only root filesystem, `/healthz`, `/readyz`).

## Configuration

Validate gateway YAML with the `gateway_config_check` MCP tool and remote config files with `remote_config_check`. Probe a running gateway with `gateway_probe`.

<!-- generated:begin example:gateway-config-yaml -->
```yaml
listen: ":8080"
sinks:
  otlp:
    endpoint: "http://otel-collector:4318"
edge:
  trusted_proxies: ["10.0.0.0/8"]
apps:
  - service_name: storefront
    origins: ["https://shop.example"]
    client_token: "pub-storefront"
    remote_config_file: "remote-config.json"
```
<!-- generated:end example:gateway-config-yaml -->

## Routes and edge security

- `POST /_o11y/v1/traces`, `POST /_o11y/v1/logs`, `POST /_o11y/v1/metrics`: OTLP/HTTP JSON ingest with `sent_at` and optional `client_token` query parameters. Metrics must use delta temporality.
- `GET /_o11y/v1/config?service=<service.name>[&client_token=<token>]`: returns `{"version":"<16 hex>","config":{...}}` with `ETag` and `304` support (`404` when no remote config is configured).
- `POST /_o11y/v1/sourcemaps`: authenticated with `Authorization: Bearer <upload-token>` from `sourcemaps.upload_token_file`.
- `POST /_o11y/v1/replay`: gzipped replay segment upload when `replay.enabled: true` and an object store is configured.

## Routing and deployment rules

- Route `/_o11y/*` on your application's own origin to the gateway so browsers avoid CORS preflights.
- Set `edge.trusted_proxies` to the ingress controller's CIDR so client IPs and rate limits work accurately.
- Never list a public CDN's IP ranges in `edge.country.trusted_from` unless origin traffic is authenticated to your own CDN zone.
- When a trusted edge hop, such as a Cloudflare Worker over a private tunnel, shares a CIDR with other callers, give it a dedicated listener under `edge.trusted_ingresses` (below).
- For mobile apps (which send no `Origin` header), set `allow_missing_origin: true` and require a `client_token`.
- Keep `preStop` sleep (5s on Kubernetes 1.30+) or `shutdown_delay: 5s` (not both) and `terminationGracePeriodSeconds: 40`.

## Dedicated trusted-edge listeners (`edge.trusted_ingresses`)

From `go/o11yrum` v0.9.0, each `edge.trusted_ingresses` entry binds its own listener for one trusted edge hop. The list is empty by default, and the primary `listen` address behaves as before. An entry sets `name`, `listen`, `trusted_proxies`, and `secret_file`, and optionally `secret_header` (default `X-O11y-Edge-Secret`), `forwarded_header` (default `X-Forwarded-For`), and `country_header`.

- A peer outside the entry's `trusted_proxies` gets 403. A request without exactly one `secret_header` value matching the secret in `secret_file` gets 401. Both checks run before CORS preflight handling and legacy proxy trust, and the verified secret header is stripped before the request goes further.
- The visitor IP comes from `forwarded_header`. A non-`OPTIONS` request without a valid address there gets 400. The gateway hashes the address at once for rate limiting.
- `country_header` is trusted as sent, so the edge must strip any client-supplied value and set it from platform metadata such as `request.cf.country`.
- `secret_header` refuses `Authorization`, `Cookie`, `Traceparent`, `Tracestate`, `Baggage`, and `Server-Timing`, and `forwarded_header` refuses the RFC 7239 `Forwarded` header.
- `SIGHUP` reloads every `secret_file` and keeps the previous secret when a read fails. `/healthz` and `/readyz` stay on the primary listener.
- `@libo11y/workers`' `createRumProxy` with `trustedEdge: { secret }` sends the matching header ([../platforms/typescript.md](../platforms/typescript.md)).
- Library callers wire a listener with `o11yrum.Handler`'s `TrustedIngressMiddleware`, `TrustedIngressHandler`, and `ReloadTrustedIngressSecrets`.
- `gateway_config_check` validates with the `go/o11yrum` release the MCP server was built against. Releases before v0.9.0 reject `trusted_ingresses` as an unknown key.

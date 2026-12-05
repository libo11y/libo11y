/**
 * @libo11y/server/edge: the parts of the server package that import no Node builtin and read no
 * process global, for edge runtimes that have fetch but not Node's modules, such as Cloudflare
 * Workers (@libo11y/workers). It holds instrumentServe, instrumentFetch, setRoute and the
 * OTLP/protobuf metrics serializer that writes exemplars, with the same API and compatibility
 * promise as the package root. edge.test.ts enforces the boundary.
 */

export { type FetchOptions, instrumentFetch } from "./fetch.ts";
export { OtlpProtobufMetricsSerializer } from "./otlp-proto-metrics.ts";
export { instrumentServe, type ServeOptions, setRoute } from "./serve.ts";

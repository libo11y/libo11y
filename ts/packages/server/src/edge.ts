/**
 * @libo11y/server/edge: compatibility re-export of @libo11y/core/edge's HTTP and protobuf metrics
 * surface (instrumentServe, instrumentFetch, setRoute, OtlpProtobufMetricsSerializer), keeping the
 * same API and compatibility promise as 0.7.0 and 0.8.0.
 */

export {
  type FetchOptions,
  instrumentFetch,
  instrumentServe,
  OtlpProtobufMetricsSerializer,
  type ServeOptions,
  setRoute,
} from "@libo11y/core/edge";

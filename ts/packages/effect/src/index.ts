/**
 * The libo11y bridge for Effect 4: layers that report an Effect program to a libo11y telemetry
 * from any platform package (@libo11y/server, @libo11y/workers, @libo11y/web, @libo11y/react-native,
 * @libo11y/rum), gated single-carrier client HTTP/WebSocket RPC propagation, and server/Workers
 * Effect combinators over @libo11y/core and @libo11y/core/edge.
 */

export {
  type ClientLayerOptions,
  type ClientRuntime,
  clientLayer,
  createTelemetryRef,
  gateSocketRpcProtocol,
  gateWebSocketConstructor,
  type HttpClientLayerOptions,
  httpClientLayer,
  type RedirectMode,
  type RpcProtocolHttpLayerOptions,
  rpcProtocolHttpLayer,
  type SocketRpcProtocolGateOptions,
  stripHttpRpcSerialization,
  type TelemetryRef,
  type TelemetrySource,
  type WebSocketConstructorFn,
  type WebSocketConstructorLayerOptions,
  type WebSocketGateOptions,
  webSocketConstructorLayer,
} from "./client.ts";
export {
  flush,
  flushWith,
  type LayerOptions,
  type Libo11yServices,
  Libo11yTelemetry,
  layer,
  layerScoped,
  type ScopedLayerOptions,
} from "./layer.ts";
export { type LoggerLayerOptions, loggerLayer, makeLogger } from "./logger.ts";
export { metricsLayer } from "./metrics.ts";
export { type SqlLayerOptions, type TracerLayerOptions, tracerLayer } from "./tracer.ts";
export { VERSION } from "./version.ts";
export {
  type AlarmSpanOptions,
  type CarrierInput,
  captureContext,
  currentTenant,
  enrichDurableObjectRpc,
  getBaggageValue,
  type LinkedContextOptions,
  linkCarriers,
  type QueueBatchSpanOptions,
  type TraceDurableObjectMethodsOptions,
  type TraceDurableObjectStubOptions,
  traceDurableObjectCall,
  traceDurableObjectMethods,
  traceDurableObjectStub,
  withAlarmSpan,
  withBaggage,
  withCronSpan,
  withLinkedContext,
  withQueueBatchSpan,
  withTenant,
} from "./workers.ts";

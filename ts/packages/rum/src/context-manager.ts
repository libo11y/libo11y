/**
 * Parents requests to the open action. When the inner context manager has no active
 * span, the open action's context is active, so fetch and XHR spans a click handler starts, even
 * after an await the StackContextManager cannot follow, become the action's children. An action
 * that has ended is never active.
 *
 * active() is called often, by @libo11y/effect at every step of an Effect, so the action's context
 * is kept until the inner context or the action changes. It is keyed on the action's span and goes
 * away with it.
 */
import { type Context, type ContextManager, type Span, trace } from "@opentelemetry/api";

export function rumContextManager(inner: ContextManager, action: () => Span | undefined): ContextManager {
  const opened = new WeakMap<Span, { readonly inner: Context; readonly ctx: Context }>();
  const cm: ContextManager = {
    active(): Context {
      const ctx = inner.active();
      if (trace.getSpan(ctx) !== undefined) return ctx;
      const a = action();
      if (a === undefined || !a.isRecording()) return ctx;
      let held = opened.get(a);
      if (held?.inner !== ctx) {
        held = { inner: ctx, ctx: trace.setSpan(ctx, a) };
        opened.set(a, held);
      }
      return held.ctx;
    },
    with: (ctx, fn, thisArg, ...args) => inner.with(ctx, fn, thisArg, ...args),
    bind: (ctx, target) => inner.bind(ctx, target),
    enable() {
      inner.enable();
      return cm;
    },
    disable() {
      inner.disable();
      return cm;
    },
  };
  return cm;
}

/**
 * The Workers context manager, over AsyncLocalStorage from node:async_hooks. workerd provides that
 * module under the nodejs_compat compatibility flag, or under nodejs_als alone. It is the only Node
 * builtin @libo11y/workers imports.
 *
 * Upstream's AsyncLocalStorageContextManager imports the unprefixed "async_hooks" and binds
 * EventEmitters, which a Worker has no use for, so this is a small manager of its own with the same
 * semantics for functions.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type Context, type ContextManager, ROOT_CONTEXT } from "@opentelemetry/api";

class WorkersContextManager implements ContextManager {
  private storage = new AsyncLocalStorage<Context>();
  private enabled = false;

  active(): Context {
    if (!this.enabled) return ROOT_CONTEXT;
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const call = (): ReturnType<F> => fn.apply(thisArg, args);
    if (!this.enabled) return call();
    return this.storage.run(ctx, call);
  }

  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== "function") return target;
    const fn = target as unknown as (...args: unknown[]) => unknown;
    const manager = this;
    const bound = function (this: unknown, ...args: unknown[]): unknown {
      return manager.with(ctx, () => fn.apply(this, args));
    };
    return bound as unknown as T;
  }

  enable(): this {
    this.enabled = true;
    return this;
  }

  disable(): this {
    this.enabled = false;
    // A fresh store, so a context entered before disable() is not active after a later enable().
    this.storage = new AsyncLocalStorage<Context>();
    return this;
  }
}

/** A new AsyncLocalStorage context manager, not yet enabled. */
export function createContextManager(): ContextManager {
  return new WorkersContextManager();
}

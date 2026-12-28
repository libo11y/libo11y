/**
 * Preloaded before Effect: hides node:async_hooks from process.getBuiltinModule, where Effect looks
 * for AsyncResource. It is how a Worker looks under the nodejs_als flag alone, which provides
 * AsyncLocalStorage and no process.getBuiltinModule.
 */
const { getBuiltinModule } = process;
process.getBuiltinModule = ((id: string) =>
  id === "node:async_hooks" ? undefined : getBuiltinModule(id)) as typeof getBuiltinModule;

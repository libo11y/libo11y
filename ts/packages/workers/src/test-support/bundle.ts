/**
 * Bundles a Worker as wrangler does under nodejs_compat: the browser target with the workerd and
 * worker conditions, and node:async_hooks left as an import for workerd to provide. Bun's browser
 * target replaces every Node builtin with a stub, --external included, so a plugin keeps this one.
 * Run it with bun, never from inside bun test, where Bun.build cannot resolve the workspace.
 *
 * Usage: bun bundle.ts ENTRY OUTFILE
 */
const [entry, outfile] = process.argv.slice(2);
if (entry === undefined || outfile === undefined) {
  console.error("usage: bun bundle.ts ENTRY OUTFILE");
  process.exit(2);
}
const result = await Bun.build({
  entrypoints: [entry],
  target: "browser",
  format: "esm",
  conditions: ["workerd", "worker", "browser"],
  plugins: [
    {
      name: "workerd-builtins",
      setup(build) {
        build.onResolve({ filter: /^node:async_hooks$/ }, (args) => ({ path: args.path, external: true }));
        build.onResolve({ filter: /^cloudflare:workers$/ }, (args) => ({ path: args.path, external: true }));
      },
    },
  ],
});
if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
const [output] = result.outputs;
if (output === undefined) {
  console.error("bundle: no output");
  process.exit(1);
}
await Bun.write(outfile, output);

/**
 * Verifies the Expo fixture's Metro web export (`dist-web/`):
 * - `@libo11y/rum-expo-router/universal` resolved to `universal-web.js`.
 * - Zero native modules (`universal-native.js` or `@libo11y/rum-react-native`) appear in any web bundle.
 * - `@libo11y/rum` (`setup.js`) splits into an async chunk that is not linked from `index.html`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface SourceMapLike {
  readonly sources?: readonly string[];
  readonly sections?: readonly { readonly map?: { readonly sources?: readonly string[] } }[];
}

function collectSources(map: SourceMapLike): string[] {
  if (Array.isArray(map.sources)) return [...map.sources];
  if (Array.isArray(map.sections)) {
    return map.sections.flatMap((section) => section.map?.sources ?? []);
  }
  return [];
}

const root = process.argv[2];
if (root === undefined) {
  console.error("usage: rn-web-check.ts DIST_WEB_DIR");
  process.exit(2);
}

const webDir = join(root, "_expo", "static", "js", "web");
const maps = readdirSync(webDir).filter((file) => file.endsWith(".map"));
const html = readFileSync(join(root, "index.html"), "utf8");

let hasWeb = false;
let hasRumAsync = false;

for (const file of maps) {
  const map = JSON.parse(readFileSync(join(webDir, file), "utf8")) as SourceMapLike;
  const sources = collectSources(map);
  if (sources.some((s) => s.includes("universal-native.js") || s.includes("@libo11y/rum-react-native"))) {
    console.error(`ts-rn-check: web export pulled native module into ${file}`);
    process.exit(1);
  }
  if (sources.some((s) => s.includes("universal-web.js"))) hasWeb = true;
  if (sources.some((s) => s.includes("@libo11y/rum/dist/setup.js"))) {
    const js = file.slice(0, -4);
    if (html.includes(js)) {
      console.error(`ts-rn-check: @libo11y/rum leaked into initial HTML chunk ${js}`);
      process.exit(1);
    }
    hasRumAsync = true;
  }
}

if (!hasWeb || !hasRumAsync) {
  console.error("ts-rn-check: web export missing universal-web.js or async @libo11y/rum chunk", {
    hasWeb,
    hasRumAsync,
  });
  process.exit(1);
}

console.log(
  "ts-rn-check: Metro web export verified (universal-web.js + async @libo11y/rum chunk, zero native imports)",
);

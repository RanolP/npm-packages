import { build, type Plugin } from "esbuild";
import { fileURLToPath } from "node:url";

// src/ ships with the package, so this resolves from both src/*.ts and dist/*.js.
const source = (path: string): string => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

const isolateModules: Readonly<Record<string, string>> = {
  "node:async_hooks": source("isolate/node-async-hooks.ts"),
  "node:util": source("isolate/node-util.ts"),
};

// Actor isolates have no node built-ins beyond the two @mekakucity/actors imports; fail at bundle time, by name.
const nodeBuiltins: Plugin = {
  name: "days-node-builtins",
  setup(build) {
    build.onResolve({ filter: /^node:/ }, ({ path }) => {
      const shim = isolateModules[path];
      if (shim) return { path: shim };
      return { errors: [{ text: `${path} is not available in days actor isolates` }] };
    });
  },
};

/** The module, and its export, that holds the ActorContextProvider of the actor isolates. */
export interface BundledContext {
  readonly module: string;
  readonly export: string;
}

/**
 * Bundles the actor modules at `entries` with the days isolate entry into one script for the days host. The
 * isolate entry comes first: it installs the decorator metadata polyfill before any actor class is defined.
 */
export const bundleActors = async (entries: readonly string[], outfile: string, context?: BundledContext): Promise<void> => {
  const modules = [source("isolate/entry.ts"), ...entries, ...(context ? [context.module] : [])];
  // Namespace imports keep every module, even from a package marked side-effect free.
  const contents = [
    ...modules.map((path, index) => `import * as m${index} from ${JSON.stringify(path)};`),
    `globalThis.__daysModules = [${modules.map((_, index) => `m${index}`).join(", ")}];`,
    ...(context
      ? [`globalThis.__daysContext = { ...${JSON.stringify(context)}, provider: m${modules.length - 1}[${JSON.stringify(context.export)}] };`]
      : []),
  ].join("\n");
  await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: "days-actors.js", loader: "js" },
    bundle: true,
    format: "iife",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["import", "module", "default"],
    target: "es2022",
    outfile,
    plugins: [nodeBuiltins],
    logLevel: "silent",
  });
};

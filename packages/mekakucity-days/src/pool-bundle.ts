import { build, type Loader, type Plugin } from "esbuild";
import { readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cachedBuild, daysBuiltin, writeWhole } from "./bundle.js";
import type { ExternalModule } from "./pool-protocol.js";

// src/ ships with the package, so this resolves from both src/*.ts and dist/*.js.
const source = (path: string): string => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

// The built-ins the worker takes from its shims (isolate/pool/node.ts), over the app isolate's: what vitest's
// worker needs of them, files and console capture included. It imports the other built-ins from the app isolate.
const shimmed = new Set([
  "assert", "console", "fs", "fs/promises", "module", "os", "path", "perf_hooks", "stream", "timers",
  "timers/promises", "tty", "url", "v8", "vm", "worker_threads",
]);

const shimNamespace = "days-pool-node";

/**
 * Builds the worker with the `vitest` installation at `vitestDir` (its package directory), whose pool runs it:
 * the worker must speak that version's protocol. Node built-ins come from the app isolate or the shims, and
 * @vitest/snapshot's environment from isolate/pool/snapshot-environment.ts.
 */
const workerPlugin = (vitestDir: string): Plugin => ({
  name: "days-pool-worker",
  setup(build) {
    build.onResolve({ filter: /^(vitest|vitest\/worker|pathe)$/ }, async ({ path, kind, pluginData }) => {
      if (pluginData === shimNamespace) return undefined;
      const resolved = await build.resolve(path, { kind, resolveDir: vitestDir, pluginData: shimNamespace });
      return resolved.errors.length > 0 ? { errors: resolved.errors } : { path: resolved.path };
    });
    build.onResolve({ filter: /^(node:)?[a-z0-9_/]+$/ }, ({ path }) => {
      const name = path.replace(/^node:/, "");
      if (!isBuiltin(name)) return undefined;
      if (shimmed.has(name)) return { path: name, namespace: shimNamespace };
      const builtin = daysBuiltin(name);
      if (builtin) return { path: builtin, external: true };
      return { errors: [{ text: `${path} is not available in days isolates` }] };
    });
    build.onLoad({ filter: /.*/, namespace: shimNamespace }, ({ path }) => ({
      contents: `module.exports = require(${JSON.stringify(source("isolate/pool/node.ts"))}).modules[${JSON.stringify(path)}];`,
      loader: "js",
      resolveDir: source("isolate/pool"),
    }));
    build.onLoad({ filter: /[\\/]@vitest[\\/]mocker[\\/]dist[\\/]redirect\.js$/ }, async ({ path }) => {
      const original = await readFile(path, "utf8");
      const contents = original.replace(/^import fs from 'node:fs';$/m, `import fs from ${JSON.stringify(source("isolate/pool/mock-fs.ts"))};`);
      if (contents === original) return { errors: [{ text: `${path} no longer imports node:fs as the days pool expects` }] };
      return { contents, loader: "js", resolveDir: dirname(path) };
    });
    build.onLoad({ filter: /[\\/]@vitest[\\/]snapshot[\\/]dist[\\/]environment\.js$/ }, () => ({
      contents: `export { NodeSnapshotEnvironment } from ${JSON.stringify(source("isolate/pool/snapshot-environment.ts"))};`,
      loader: "js",
    }));
  },
});

/**
 * The directory of the pool worker app for the vitest whose `dist` directory is `distPath`, from a cache in the
 * temp directory while none of the files it was built from changed.
 */
export const poolWorkerApp = (distPath: string): Promise<string> => {
  let app = apps.get(distPath);
  if (!app) {
    app = buildPoolWorkerApp(distPath);
    apps.set(distPath, app);
    app.catch(() => apps.delete(distPath));
  }
  return app;
};

// One build per vitest in this process, which its workers share.
const apps = new Map<string, Promise<string>>();

const buildPoolWorkerApp = async (distPath: string): Promise<string> => {
  const vitestDir = dirname(resolve(distPath));
  // The bundle is vitest's worker, so it sits where vitest's stack filter takes its frames for vitest's own.
  const worker = await cachedBuild({ pool: vitestDir, worker: "vitest/dist/worker.js" }, "", (digest) => join(`pool-${digest}`, "vitest", "dist", "worker.js"), async () => {
    const vitestIndex = join(vitestDir, "dist", "index.js");
    const result = await build({
      entryPoints: [source("isolate/pool/worker.ts")],
      absWorkingDir: vitestDir,
      bundle: true,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["import", "module", "default"],
      target: "es2022",
      write: false,
      metafile: true,
      define: { __DAYS_POOL_VITEST__: JSON.stringify(vitestIndex) },
      // The DOM environments vitest loads only when a test file asks for one.
      external: ["@edge-runtime/vm", "happy-dom", "jsdom"],
      plugins: [workerPlugin(vitestDir)],
      logLevel: "silent",
    });
    return {
      text: result.outputFiles[0]!.text,
      inputs: Object.keys(result.metafile.inputs)
        .filter((path) => !path.startsWith(`${shimNamespace}:`))
        .map((path) => resolve(vitestDir, path)),
    };
  });
  const app = resolve(dirname(worker), "..", "..");
  const entry = join(app, "index.js");
  await writeWhole(entry, `export { default } from "./vitest/dist/worker.js";\n`);
  return app;
};

/**
 * The module at `file` as CommonJS for the pool worker. Every module it imports, its own package's files
 * included, stays a `require` that `requires` maps to that module's resolved file, so each file runs once and
 * keeps one instance, as in Node. Dynamic imports become requires the worker loads ahead, and `import.meta` is
 * the module's own. `conditions` are the ones `node --conditions` adds, which package exports resolve with.
 */
const loaderOf = (file: string): Loader => {
  const extension = extname(file);
  if (extension === ".json") return "json";
  if ([".ts", ".mts", ".cts"].includes(extension)) return "ts";
  return "js";
};

export const bundleExternal = async (file: string, conditions: readonly string[] = []): Promise<ExternalModule> => {
  const requires: Record<string, string> = {};
  const plugin: Plugin = {
    name: "days-pool-external",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async ({ path, kind, resolveDir, importer, pluginData }) => {
        if (pluginData === "days-pool-external") return undefined;
        if (isBuiltin(path)) {
          requires[path] = path.startsWith("node:") ? path : `node:${path}`;
          return { path, external: true };
        }
        const resolved = await build.resolve(path, { kind, resolveDir, importer, pluginData: "days-pool-external" });
        if (resolved.errors.length > 0) return { errors: resolved.errors };
        requires[path] = resolved.path;
        return { path, external: true };
      });
    },
  };
  const result = await build({
    // From stdin, so esbuild does not read the file as Node's ESM, whose default import of another converted
    // module would get that module's whole exports object instead of its default export.
    stdin: { contents: await readFile(file, "utf8"), sourcefile: file, resolveDir: dirname(file), loader: loaderOf(file) },
    bundle: true,
    format: "cjs",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["module", ...conditions],
    target: "es2022",
    supported: { "dynamic-import": false },
    define: { "import.meta": "__days_import_meta" },
    write: false,
    plugins: [plugin],
    logLevel: "silent",
  });
  return { code: result.outputFiles[0]!.text, requires };
};

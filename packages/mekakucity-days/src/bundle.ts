import { build, type Plugin } from "esbuild";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// src/ ships with the package, so this resolves from both src/*.ts and dist/*.js.
const source = (path: string): string => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

const isolateModules: Readonly<Record<string, string>> = {
  "node:async_hooks": source("isolate/node-async-hooks.ts"),
  "node:util": source("isolate/node-util.ts"),
};

// The Node built-ins every days isolate has, which the bundle takes from the isolate's `__daysApp.modules`.
const hostModules = new Set(["node:buffer", "node:crypto", "node:events", "node:process"]);

// Any other node built-in fails at bundle time, by name.
const nodeBuiltins: Plugin = {
  name: "days-node-builtins",
  setup(build) {
    build.onResolve({ filter: /^node:/ }, ({ path }) => {
      const shim = isolateModules[path];
      if (shim) return { path: shim };
      if (hostModules.has(path)) return { path, namespace: "days-host" };
      return { errors: [{ text: `${path} is not available in days actor isolates` }] };
    });
    build.onLoad({ filter: /.*/, namespace: "days-host" }, ({ path }) => ({
      contents: `module.exports = globalThis.__daysApp.modules[${JSON.stringify(path)}];`,
      loader: "js",
    }));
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
 * Answers with the script and the files it was built from.
 */
const buildBundle = async (entries: readonly string[], context?: BundledContext): Promise<{ text: string; inputs: string[] }> => {
  const modules = [source("isolate/entry.ts"), ...entries, ...(context ? [context.module] : [])];
  // Namespace imports keep every module, even from a package marked side-effect free.
  const contents = [
    ...modules.map((path, index) => `import * as m${index} from ${JSON.stringify(path)};`),
    `globalThis.__daysModules = [${modules.map((_, index) => `m${index}`).join(", ")}];`,
    ...(context
      ? [`globalThis.__daysContext = { ...${JSON.stringify(context)}, provider: m${modules.length - 1}[${JSON.stringify(context.export)}] };`]
      : []),
  ].join("\n");
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: "<days-actors>", loader: "js" },
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["import", "module", "default"],
    target: "es2022",
    write: false,
    metafile: true,
    plugins: [nodeBuiltins],
    logLevel: "silent",
  });
  return {
    text: result.outputFiles[0]!.text,
    // The generated entry (`<days-actors>`) and the isolate's built-ins (`days-host:`) are not files; they follow
    // from `entries` and `context`.
    inputs: Object.keys(result.metafile.inputs)
      .filter((path) => !path.startsWith("<") && !path.startsWith("days-host:"))
      .map((path) => resolve(path)),
  };
};

/** Bundles the actor modules into `outfile`. */
export const bundleActors = async (entries: readonly string[], outfile: string, context?: BundledContext): Promise<void> => {
  await writeFile(outfile, (await buildBundle(entries, context)).text);
};

const cacheDirectory = join(tmpdir(), "mekakucity-days");

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Changes when the file is rewritten; throws when it is gone. */
const fingerprint = async (path: string): Promise<string> => {
  const stats = await stat(path);
  return `${stats.size}:${stats.mtimeMs}`;
};

/** Writes `data` to `path` so that readers see the old file or the whole new one. */
export const writeWhole = async (path: string, data: string): Promise<void> => {
  const partial = `${path}.${randomUUID()}`;
  await writeFile(partial, data);
  await rename(partial, path);
};

interface Manifest {
  readonly output: string;
  /** Fingerprints of the files the output was built from. */
  readonly inputs: Record<string, string>;
}

/** A built text and the files it was built from. */
export interface Built {
  readonly text: string;
  readonly inputs: readonly string[];
}

/**
 * The output of `build`, from a cache in the temp directory while none of the files it was built from changed.
 * `key` names what is built; `name` places an output in the cache directory by its digest, which also covers
 * `salt`.
 */
export const cachedBuild = async (
  key: unknown, salt: string, name: (digest: string) => string, build: () => Promise<Built>,
): Promise<string> => {
  await mkdir(cacheDirectory, { recursive: true });
  const manifestPath = join(cacheDirectory, `${digest(JSON.stringify({ key, salt }))}.json`);
  const manifest = await readFile(manifestPath, "utf8").then((text) => JSON.parse(text) as Manifest, () => undefined);
  if (manifest) {
    const paths = [manifest.output, ...Object.keys(manifest.inputs)];
    const current = await Promise.all(paths.map((path) => fingerprint(path).catch(() => undefined)));
    if (current[0] !== undefined && paths.slice(1).every((path, index) => current[index + 1] === manifest.inputs[path])) {
      return manifest.output;
    }
  }
  const { text, inputs } = await build();
  const output = join(cacheDirectory, name(digest(`${salt}\0${text}`)));
  const prints = await Promise.all(inputs.map(fingerprint));
  if (!(await fingerprint(output).then(() => true, () => false))) {
    await mkdir(dirname(output), { recursive: true });
    await writeWhole(output, text);
  }
  await writeWhole(manifestPath, JSON.stringify({ output, inputs: Object.fromEntries(inputs.map((path, index) => [path, prints[index]])) } satisfies Manifest));
  return output;
};

/**
 * The bundle of the actor modules for `binary`, from a cache in the temp directory while none of the files it
 * was built from changed. Bundles are named by their content and binary, so the days host can keep the V8
 * snapshot of each one next to it.
 */
export const cachedBundle = async (entries: readonly string[], binary: string, context?: BundledContext): Promise<string> =>
  cachedBuild({ entries, context }, `${binary}\0${await fingerprint(binary)}`, (digest) => `${digest}.js`, () => buildBundle(entries, context));

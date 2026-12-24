import { build, type Plugin } from "esbuild";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// src/ ships with the package, so this resolves from both src/*.ts and dist/*.js.
const source = (path: string): string => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

/**
 * The Node built-ins every days isolate has, by name without `node:`, with the names each exports. A name that
 * starts with `node:`, such as `node:sqlite`, has no unprefixed form, as in Node. The host's module loader reads
 * the same file.
 */
export const nodeBuiltins: Readonly<Record<string, readonly string[]>> = JSON.parse(
  readFileSync(source("isolate/node-builtins.json"), "utf8"),
);

/** `node:<name>` for a specifier that names a built-in of days isolates, with or without `node:`. */
export const daysBuiltin = (specifier: string): string | undefined => {
  if (nodeBuiltins[specifier] && specifier.startsWith("node:")) return specifier;
  const name = specifier.replace(/^node:/, "");
  return nodeBuiltins[name] ? `node:${name}` : undefined;
};

/**
 * A Node built-in days isolates lack, as Workers' nodejs_compat gives one: importing it works, with Node's export
 * names, and using an export throws by name. Packages often import such a module on a path they never take.
 */
const unavailableModule = async (builtin: string): Promise<string> => {
  const names = Object.keys((await import(builtin)) as object).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== "default");
  return [
    `const fail = (name) => () => { throw new Error(\`\${name} is not available in days isolates\`); };`,
    `const stub = (name) => new Proxy(fail(name), { get: (_, key) => (typeof key === "symbol" ? undefined : fail(\`\${name}.\${key}\`)) });`,
    `export default stub(${JSON.stringify(builtin)});`,
    ...names.map((name) => `export const ${name} = stub(${JSON.stringify(`${builtin}.${name}`)});`),
  ].join("\n");
};

// Built-ins come from the isolate's `__daysApp.modules`; other Node built-ins are stubs that throw when used.
const builtinsPlugin: Plugin = {
  name: "days-node-builtins",
  setup(build) {
    build.onResolve({ filter: /^(node:)?[a-z_]+(\/[a-z_]+)?$/ }, ({ path }) => {
      const builtin = daysBuiltin(path);
      if (!builtin) {
        if (isBuiltin(path)) return { path: path.startsWith("node:") ? path : `node:${path}`, namespace: "days-unavailable" };
        if (path.startsWith("node:")) return { errors: [{ text: `${path} is not a Node built-in` }] };
        return undefined;
      }
      return { path: builtin, namespace: "days-host" };
    });
    build.onLoad({ filter: /.*/, namespace: "days-unavailable" }, async ({ path }) => ({
      contents: await unavailableModule(path),
      loader: "js",
    }));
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
    "m0.evaluated();",
  ].join("\n");
  // The clock and random values the modules see while they evaluate: fixed per bundle, as a snapshot of it fixes them.
  const evaluation = { seed: randomUUID(), now: Date.now() };
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: "<days-actors>", loader: "js" },
    banner: { js: `globalThis.__daysEvaluation = ${JSON.stringify(evaluation)};` },
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["import", "module", "default"],
    target: "es2022",
    write: false,
    metafile: true,
    plugins: [builtinsPlugin],
    logLevel: "silent",
  });
  return {
    text: result.outputFiles[0]!.text,
    // The generated entry (`<days-actors>`), the isolate's built-ins (`days-host:`) and the stubs of the others
    // (`days-unavailable:`) are not files; they follow from `entries` and `context`.
    inputs: Object.keys(result.metafile.inputs)
      .filter((path) => !path.startsWith("<") && !path.startsWith("days-host:") && !path.startsWith("days-unavailable:"))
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

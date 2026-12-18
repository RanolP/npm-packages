// Runs the modules vitest leaves outside its module graph, such as packages in node_modules. The pool turns each
// file into CommonJS; the worker fetches it and everything it requires, then evaluates them as Node would, so a
// file that two others require is one instance and require cycles see partial exports.
import { dirname } from "pathe";
import type { ExternalModule } from "../../pool-protocol.js";
import { ask } from "./channel.js";
import { modules as shims } from "./node.js";

const { pathToFileURL } = shims.url as { pathToFileURL(path: string): URL };

/** A Node built-in as `require` gives it, and as `import` does. */
type Builtin = { readonly builtin: unknown; readonly namespace: Record<string, unknown> };

/** A module that could not be fetched, such as a built-in the isolate lacks. Requiring it throws `error`. */
type Missing = { readonly error: unknown };

type Source = Builtin | ExternalModule | Missing;

const sources = new Map<string, Promise<Source>>();

/**
 * Makes `namespace` the module at `id` for every import and require, as the worker does for the `vitest` it
 * runs: a package that imports vitest must get that instance, not a copy without its test runner.
 */
export const provide = (id: string, namespace: Record<string, unknown>): void => {
  sources.set(id, Promise.resolve({ builtin: namespace, namespace }));
};
const instances = new Map<string, { exports: unknown }>();

/** The built-ins of the app isolate, as production code gets them. They come before the worker's shims. */
const hosted = (globalThis as { __daysApp?: { modules?: Record<string, unknown> } }).__daysApp?.modules ?? {};
const inHost = (name: string): boolean => hosted[`node:${name}`] !== undefined;

const isBuiltin = (id: string): boolean => id.startsWith("node:") || inHost(id) || shims[id] !== undefined;

const fetchSource = (id: string): Promise<Source> => {
  let source = sources.get(id);
  if (!source) {
    source = isBuiltin(id)
      ? (async (): Promise<Builtin> => {
        const name = id.replace(/^node:/, "");
        const shim = inHost(name) ? undefined : shims[name];
        if (shim) return { builtin: shim, namespace: { ...shim, default: shim } };
        // The app isolate's own built-ins, whose default export is what Node's require gives.
        const namespace = (await import(`node:${name}`)) as Record<string, unknown>;
        return { builtin: namespace.default ?? namespace, namespace };
      })()
      : (ask({ t: "external", id }) as Promise<ExternalModule>);
    // A module may require another only on a path it never takes, as Node allows.
    source = source.catch((error: unknown): Missing => ({ error }));
    sources.set(id, source);
  }
  return source;
};

/** Fetches `id` and every module it requires, once each. */
const fetchGraph = async (id: string, seen: Set<string>): Promise<void> => {
  if (seen.has(id)) return;
  seen.add(id);
  const source = await fetchSource(id);
  if ("requires" in source) await Promise.all(Object.values(source.requires).map((dependency) => fetchGraph(dependency, seen)));
};

/** Node's require of a fetched module: its exports, evaluated on first require. */
const evaluateFetched = (id: string, source: Source): unknown => {
  const known = instances.get(id);
  if (known) return known.exports;
  if ("error" in source) throw source.error;
  if ("builtin" in source) {
    instances.set(id, { exports: source.builtin });
    return source.builtin;
  }
  const module = { exports: {} as unknown };
  instances.set(id, module);
  const define = (0, eval)(
    `(function (exports, require, module, __filename, __dirname, __days_import_meta) {${source.code}\n})\n//# sourceURL=${id}`,
  ) as (...args: unknown[]) => void;
  const meta = { url: pathToFileURL(id).href, filename: id, dirname: dirname(id) };
  const require = (specifier: string): unknown => {
    const dependency = source.requires[specifier];
    if (dependency === undefined) throw new Error(`${id} requires "${specifier}", which the days pool did not resolve`);
    return evaluateFetched(dependency, syncSource(dependency));
  };
  define.call(module.exports, module.exports, require, module, id, dirname(id), meta);
  return module.exports;
};

const settled = new Map<string, Source>();

/** A source `fetchGraph` already fetched. */
const syncSource = (id: string): Source => {
  const source = settled.get(id);
  if (!source) throw new Error(`The days pool worker required ${id} before fetching it`);
  return source;
};

/** The module namespace of the external module `id`, as `import()` would give it. */
export const importExternal = async (id: string): Promise<Record<string, unknown>> => {
  const file = id.startsWith("file://") ? decodeURIComponent(new URL(id).pathname) : id;
  const seen = new Set<string>();
  await fetchGraph(file, seen);
  for (const fetched of seen) settled.set(fetched, await fetchSource(fetched));
  const source = syncSource(file);
  if ("namespace" in source) return source.namespace;
  const exports = evaluateFetched(file, source);
  if (exports !== null && typeof exports === "object" && (exports as { __esModule?: boolean }).__esModule) {
    return { ...(exports as Record<string, unknown>) };
  }
  return { ...(typeof exports === "object" && exports !== null ? exports : {}), default: exports };
};

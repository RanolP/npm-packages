import type { Encoded } from "./codec.js";

/**
 * Lines between the vitest pool in the test process and its worker in a days app isolate, over one HTTP request:
 * the request body carries the pool's lines and the response body the worker's. Every value is codec-encoded.
 *
 * - either way: {@link VitestLine}, a message of vitest's own worker protocol
 * - worker → pool: {@link AskLine}, for what an isolate cannot do itself
 * - pool → worker: {@link AnswerLine}
 */
export interface VitestLine {
  readonly v: Encoded;
}

export interface AskLine {
  readonly q: number;
  readonly ask: PoolAsk;
}

export type AnswerLine =
  | { readonly a: number; readonly ok: true; readonly value: Encoded }
  | { readonly a: number; readonly ok: false; readonly error: { readonly message: string; readonly code?: string } };

export type PoolLine = VitestLine | AskLine | AnswerLine;

/**
 * What the worker asks the pool, with what the pool answers:
 *
 * - `external`: a module vitest runs outside its module graph, such as a package in node_modules, as a
 *   {@link ExternalModule}
 * - `readFile`: a file's text; `writeFile`, `mkdir` and `unlink` change files and answer `null`
 * - `project`: the pool's working directory, which the worker takes as its own, and the files and directories
 *   under the project root, for vitest's search for `__mocks__`, which checks files synchronously
 */
export type PoolAsk =
  | { readonly t: "external"; readonly id: string }
  | { readonly t: "readFile"; readonly path: string }
  | { readonly t: "writeFile"; readonly path: string; readonly text: string }
  | { readonly t: "mkdir"; readonly path: string }
  | { readonly t: "unlink"; readonly path: string }
  | { readonly t: "project" };

/** The pool's working directory, and absolute paths under a project root outside node_modules and dot directories. */
export interface Project {
  readonly cwd: string;
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

/**
 * A CommonJS function body that defines the module at `id`, which reads its `import.meta` as
 * `__days_import_meta`. `requires` maps each specifier its `require` calls to the id the worker loads for it
 * first: another {@link ExternalModule}, or a Node built-in.
 */
export interface ExternalModule {
  readonly code: string;
  readonly requires: Readonly<Record<string, string>>;
}

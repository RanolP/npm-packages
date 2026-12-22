import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { HostLink, type HostRequestHandler } from "./link.js";
import type { DoneLine, InvokeBody, RequestLine } from "./protocol.js";

export type { HostRequestHandler } from "./link.js";

/** A running days host process: one isolate per actor, driven over its stdin and stdout. */
export class DaysHost {
  readonly #process: ChildProcessByStdio<Writable, Readable, null>;
  readonly #link: HostLink;

  /** `env` becomes the actors' `process.env`, through the host's environment rather than its arguments, which
   *  every user of the machine can list. */
  constructor(binary: string, bundle: string, onRequest: HostRequestHandler, env?: Readonly<Record<string, string>>) {
    this.#process = spawn(binary, ["--bundle", bundle], {
      stdio: ["pipe", "pipe", "inherit"],
      ...(env ? { env: { ...process.env, DAYS_ACTOR_ENV: JSON.stringify(env) } } : {}),
    });
    this.#link = new HostLink((line) => this.#process.stdin.write(`${line}\n`), onRequest);
    createInterface({ input: this.#process.stdout }).on("line", (text) => this.#link.receive(JSON.parse(text) as DoneLine | RequestLine));
    this.#process.on("error", (error) => this.#link.fail(error));
    this.#process.on("exit", (code, signal) => this.#link.fail(new Error(`The days host exited (${signal ?? `code ${code}`})`)));
    // Sends to a host that already exited fail through `exit`.
    this.#process.stdin.on("error", () => {});
  }

  /** Runs `body` in the isolate of `actor`, starting one if needed, and resolves with its decoded answer. */
  invoke(actor: string, body: InvokeBody): Promise<unknown> {
    return this.#link.invoke(actor, body);
  }

  /** Drops the isolates of `actors`. The next invoke of each one must carry `init` again. */
  forget(actors: readonly string[]): Promise<void> {
    return this.#link.forget(actors);
  }

  close(): Promise<void> {
    if (this.#process.exitCode !== null || this.#process.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>((resolve) => this.#process.once("exit", () => resolve()));
    this.#process.stdin.end();
    return exited;
  }
}

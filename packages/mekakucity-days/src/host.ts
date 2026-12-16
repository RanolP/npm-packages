import * as Actors from "@mekakucity/actors";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { decode, encode, errorClassesOf, type Encoded } from "./codec.js";
import type { DoneLine, HostRequest, InvokeBody, ReplyLine, RequestLine } from "./protocol.js";

const errorClasses = errorClassesOf(Actors);

/** Answers the requests an actor makes while its action runs. Must record a `detach` before it returns. */
export type HostRequestHandler = (actor: string, request: HostRequest) => unknown;

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

const encodeError = (error: unknown): Encoded => {
  try {
    return encode(error);
  } catch {
    return encode(new Error(String(error)));
  }
};

/** A running days host process: one isolate per actor, driven over its stdin and stdout. */
export class DaysHost {
  readonly #process: ChildProcessByStdio<Writable, Readable, null>;
  readonly #pending = new Map<number, Pending>();
  #next = 0;
  #exit: Error | undefined;

  constructor(binary: string, bundle: string, onRequest: HostRequestHandler) {
    this.#process = spawn(binary, ["--bundle", bundle], { stdio: ["pipe", "pipe", "inherit"] });
    createInterface({ input: this.#process.stdout }).on("line", (text) => {
      const line = JSON.parse(text) as DoneLine | RequestLine;
      if (line.t === "req") this.#answer(line, onRequest);
      else this.#settle(line);
    });
    const fail = (error: Error) => {
      this.#exit ??= error;
      for (const pending of this.#pending.values()) pending.reject(this.#exit);
      this.#pending.clear();
    };
    this.#process.on("error", fail);
    this.#process.on("exit", (code, signal) => fail(new Error(`The days host exited (${signal ?? `code ${code}`})`)));
    // Sends to a host that already exited fail through `exit`.
    this.#process.stdin.on("error", () => {});
  }

  /** Runs `body` in the isolate of `actor`, starting one if needed, and resolves with its decoded answer. */
  invoke(actor: string, body: InvokeBody): Promise<unknown> {
    return this.#send((id) => ({ t: "invoke", id, actor, body: encode(body) }));
  }

  /** Drops the isolates of `actors`. The next invoke of each one must carry `init` again. */
  async forget(actors: readonly string[]): Promise<void> {
    if (actors.length > 0) await this.#send((id) => ({ t: "forget", id, actors }));
  }

  close(): Promise<void> {
    if (this.#process.exitCode !== null || this.#process.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>((resolve) => this.#process.once("exit", () => resolve()));
    this.#process.stdin.end();
    return exited;
  }

  #send(line: (id: number) => object): Promise<unknown> {
    if (this.#exit) return Promise.reject(this.#exit);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#process.stdin.write(`${JSON.stringify(line(id))}\n`);
    });
  }

  #settle(line: DoneLine): void {
    const pending = this.#pending.get(line.id);
    if (!pending) return;
    this.#pending.delete(line.id);
    if (line.ok) pending.resolve(line.value === undefined ? undefined : decode(line.value, errorClasses));
    else pending.reject(decode(line.error, errorClasses));
  }

  #answer(line: RequestLine, onRequest: HostRequestHandler): void {
    const reply = (fields: { ok: true; value: Encoded } | { ok: false; error: Encoded }) => {
      const answer: ReplyLine = { t: "reply", id: line.id, ...fields };
      this.#process.stdin.write(`${JSON.stringify(answer)}\n`);
    };
    // Runs onRequest synchronously, so a detach is recorded before the action's done line is read.
    new Promise((resolve) => resolve(onRequest(line.actor, decode(line.body, errorClasses) as HostRequest))).then(
      (value) => reply({ ok: true, value: encode(value) }),
      (error) => reply({ ok: false, error: encodeError(error) }),
    );
  }
}

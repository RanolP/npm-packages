import * as Actors from "@mekakucity/actors";
import { decode, encode, errorClassesOf, type Encoded } from "./codec.js";
import type { DoneLine, HostRequest, InvokeBody, ReplyLine, RequestLine } from "./protocol.js";

const errorClasses = errorClassesOf(Actors);

/** Answers the requests an actor makes while its action runs. Must record a `detach` before it returns. */
export type HostRequestHandler = (actor: string, request: HostRequest) => unknown;

/** Encodes an error, or its message when the error itself cannot be encoded. */
export const encodeError = (error: unknown): Encoded => {
  try {
    return encode(error);
  } catch {
    return encode(new Error(String(error)));
  }
};

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/**
 * The line protocol with the actor isolates of a days host, over whatever carries the lines: the host process's
 * stdio for tests, or the host's channels for the coordinator of an app.
 */
export class HostLink {
  readonly #write: (line: string) => void;
  readonly #onRequest: HostRequestHandler;
  readonly #pending = new Map<number, Pending>();
  #next = 0;
  #exit: Error | undefined;

  constructor(write: (line: string) => void, onRequest: HostRequestHandler) {
    this.#write = write;
    this.#onRequest = onRequest;
  }

  /** Runs `body` in the isolate of `actor`, starting one if needed, and resolves with its decoded answer. */
  invoke(actor: string, body: InvokeBody): Promise<unknown> {
    return this.#send((id) => ({ t: "invoke", id, actor, body: encode(body) }));
  }

  /** Drops the isolates of `actors`. The next invoke of each one must carry `init` again. */
  async forget(actors: readonly string[]): Promise<void> {
    if (actors.length > 0) await this.#send((id) => ({ t: "forget", id, actors }));
  }

  /** Takes a line the host sent. */
  receive(line: DoneLine | RequestLine): void {
    if (line.t === "req") this.#answer(line);
    else this.#settle(line);
  }

  /** Fails every invoke waiting for an answer, and every later one. */
  fail(error: Error): void {
    this.#exit ??= error;
    for (const pending of this.#pending.values()) pending.reject(this.#exit);
    this.#pending.clear();
  }

  #send(line: (id: number) => object): Promise<unknown> {
    if (this.#exit) return Promise.reject(this.#exit);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write(JSON.stringify(line(id)));
    });
  }

  #settle(line: DoneLine): void {
    const pending = this.#pending.get(line.id);
    if (!pending) return;
    this.#pending.delete(line.id);
    if (line.ok) pending.resolve(line.value === undefined ? undefined : decode(line.value, errorClasses));
    else pending.reject(decode(line.error, errorClasses));
  }

  #answer(line: RequestLine): void {
    const reply = (fields: { ok: true; value: Encoded } | { ok: false; error: Encoded }) => {
      const answer: ReplyLine = { t: "reply", id: line.id, ...fields };
      this.#write(JSON.stringify(answer));
    };
    // Runs onRequest synchronously, so a detach is recorded before the action's done line is read.
    new Promise((resolve) => resolve(this.#onRequest(line.actor, decode(line.body, errorClasses) as HostRequest))).then(
      (value) => reply({ ok: true, value: encode(value) }),
      (error) => reply({ ok: false, error: encodeError(error) }),
    );
  }
}

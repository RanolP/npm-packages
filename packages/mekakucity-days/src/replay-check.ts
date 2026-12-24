// The replay check of a test runtime: a delivery or timer run's top-level action runs again, in a fresh isolate, on
// what its first run recorded, and must ask for the same things in the same order. What a run reads that the
// journal does not capture, such as a key `crypto.subtle` made, shows up here instead of after a restart.
import { ActorRuntimeError } from "@mekakucity/actors";
import { encode } from "./codec.js";
import type { EffectRecord, HostRequest } from "./protocol.js";

const same = (left: unknown, right: unknown): boolean => JSON.stringify(encode(left)) === JSON.stringify(encode(right));

const describe = (request: HostRequest): string => {
  switch (request.op) {
    case "call":
    case "detach":
      return `${request.op} ${request.target.type}.${request.action}`;
    case "commit":
      return `a commit of ${Object.keys(request.changed).join(", ") || "no fields"}${request.end ? ` (${request.end})` : ""}`;
    default:
      return request.op;
  }
};

type Outcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };

/** What a run's top-level action asked for and got, kept for its check. */
export class RunCapture {
  readonly #effects: EffectRecord[];
  readonly #bodies: Map<number, string>;
  readonly #requests: { readonly request: HostRequest; readonly outcome: Promise<Outcome> }[] = [];

  /** `recorded` is what an earlier run journaled, with the bodies kept apart from it by position. */
  constructor(recorded: readonly EffectRecord[], bodies: ReadonlyMap<number, string>) {
    this.#effects = [...recorded];
    this.#bodies = new Map(bodies);
  }

  effect(record: EffectRecord, apart: string | undefined): void {
    if (apart !== undefined) this.#bodies.set(this.#effects.length, apart);
    this.#effects.push(record);
  }

  /** Answers `request` with `answer()`, and keeps what it answered. */
  request(request: HostRequest, answer: () => unknown): unknown {
    let value: unknown;
    try {
      value = answer();
    } catch (error) {
      this.#requests.push({ request, outcome: Promise.resolve({ ok: false, error }) });
      throw error;
    }
    const outcome = Promise.resolve(value).then((value): Outcome => ({ ok: true, value }), (error: unknown): Outcome => ({ ok: false, error }));
    this.#requests.push({ request, outcome });
    return value;
  }

  get effects(): readonly EffectRecord[] {
    return this.#effects;
  }

  check(): ReplayCheck {
    return new ReplayCheck(this.#bodies, this.#requests);
  }
}

/** Answers the rerun of a check from its capture, and keeps the first way it differed. */
export class ReplayCheck {
  readonly #bodies: ReadonlyMap<number, string>;
  readonly #requests: readonly { readonly request: HostRequest; readonly outcome: Promise<Outcome> }[];
  #next = 0;
  #mismatch: string | undefined;

  constructor(bodies: ReadonlyMap<number, string>, requests: readonly { readonly request: HostRequest; readonly outcome: Promise<Outcome> }[]) {
    this.#bodies = bodies;
    this.#requests = requests;
  }

  answer(request: HostRequest): unknown {
    switch (request.op) {
      case "effect":
        return this.#fail(`it journaled a ${request.record.kind} the first run did not`);
      case "mismatch":
        return this.#fail(request.detail);
      case "body": {
        const body = this.#bodies.get(request.effect);
        return body ?? this.#fail(`it asked for a body the first run did not keep, at effect ${request.effect}`);
      }
      default: {
        const captured = this.#requests[this.#next++];
        if (!captured) return this.#fail(`it sent ${describe(request)} after every request of the first run`);
        if (!same(captured.request, request)) {
          return this.#fail(
            describe(captured.request) === describe(request)
              ? `it sent ${describe(request)} with other values than the first run's`
              : `it sent ${describe(request)} where the first run sent ${describe(captured.request)}`,
          );
        }
        return captured.outcome.then((outcome) => (outcome.ok ? outcome.value : Promise.reject(outcome.error)));
      }
    }
  }

  /** How the rerun differed from the first run, once it ended, if it did. */
  done(): string | undefined {
    if (this.#mismatch === undefined && this.#next < this.#requests.length) {
      this.#mismatch = `it stopped after ${this.#next} of the first run's ${this.#requests.length} requests`;
    }
    return this.#mismatch;
  }

  #fail(mismatch: string): never {
    this.#mismatch ??= mismatch;
    throw new ActorRuntimeError(`The replay check stopped the rerun: ${mismatch}`);
  }
}

// The outside effects of a journaled action: fetch calls, and the clock and random values its code read. A run that
// goes again after a restart replays them from the journal, so it sees what the first run saw and sends nothing
// twice, until its code asks for something the first run did not.
import { AsyncLocalStorage } from "node:async_hooks";
import { ActorRuntimeError } from "@mekakucity/actors";
import type { EffectRecord, FetchRetry, NondetValue, RecordedResponse } from "../protocol.js";

type Crypto = typeof globalThis.crypto;

/** The journal of the running action, read by the global wrappers. */
const current = new AsyncLocalStorage<EffectJournal | undefined>();

/** Runs `work` outside any action's journal, as code the action calls into but that is not the action's own. */
export const outsideEffects = <Result>(work: () => Result): Result => current.run(undefined, work);

/** Bodies longer than this, in base64, are kept apart from their record and read only when a replay reaches them. */
const APART_LENGTH = Math.ceil((64 * 1024) / 3) * 4;

/** Statuses whose response has no body. */
const nullBody = new Set([204, 205, 304]);

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const base64 = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

const unbase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** The isolate's sources of clock and random values. */
interface Values {
  readonly now: () => number;
  readonly perf: () => number;
  readonly random: () => number;
  /** Fills `bytes` and answers it. */
  readonly bytes: (bytes: Uint8Array) => Uint8Array;
  readonly uuid: () => `${string}-${string}-${string}-${string}-${string}`;
}

interface Live extends Values {
  readonly fetch: typeof fetch;
  readonly setTimeout: typeof setTimeout;
  readonly clearTimeout: typeof clearTimeout;
  readonly digest: (data: ArrayBuffer | Uint8Array) => Promise<ArrayBuffer>;
}

let live: Live | undefined;
/** Where clock and random values come from now: fixed ones while the actor modules evaluate, then the live ones. */
let values: Values | undefined;
/** Journals open in this isolate: finalizers wait until there are none. */
let openJournals = 0;
const finalizers: (() => void)[] = [];

/** What the bundle fixes for the actor modules' evaluation, the same in every isolate that evaluates it. */
export interface Evaluation {
  readonly seed: string;
  /** What `Date.now()` answers, in epoch milliseconds. */
  readonly now: number;
}

/**
 * A clock and `Math.random` values that follow from `seed` alone (sfc32, seeded by cyrb128). `crypto` stays live:
 * code takes its values for secrets, which a seed in the bundle would give away.
 */
const fixedValues = ({ seed, now }: Evaluation, live: Values): Values => {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let index = 0; index < seed.length; index++) {
    const code = seed.charCodeAt(index);
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  }
  let [a, b, c, d] = [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
  const next = (): number => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return t >>> 0;
  };
  return { now: () => now, perf: () => 0, random: () => next() / 2 ** 32, bytes: live.bytes, uuid: live.uuid };
};

/** Methods a server must handle alike however often it gets them (RFC 9110), so a lost response may be sent again. */
const idempotentMethods = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);

/**
 * Wraps the isolate's fetch, clock, random and garbage collection hooks once, so that code running under a journal
 * goes through it; code under none gets the originals. With `evaluation`, the clock and `Math.random` are fixed by
 * it until {@link evaluated}, so that every isolate evaluates the actor modules alike, as one snapshot of them would.
 */
export const installEffects = (evaluation?: Evaluation): void => {
  if (live) return;
  const { performance } = globalThis;
  const RealDate = Date;
  // The crypto object is wrapped on first use, not here: a V8 snapshot of an isolate that touched it cannot be made.
  const cryptoProperty = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  let real: { readonly crypto: Crypto; readonly bytes: Crypto["getRandomValues"]; readonly uuid: Crypto["randomUUID"] } | undefined;
  const realCrypto = () => {
    if (real) return real;
    const crypto = (cryptoProperty.get ? cryptoProperty.get.call(globalThis) : cryptoProperty.value) as Crypto;
    real = { crypto, bytes: crypto.getRandomValues.bind(crypto), uuid: crypto.randomUUID.bind(crypto) };
    wrapCrypto(crypto);
    return real;
  };
  Object.defineProperty(globalThis, "crypto", { get: () => realCrypto().crypto, configurable: true, enumerable: false });
  const source: Live = {
    fetch: globalThis.fetch.bind(globalThis),
    now: RealDate.now.bind(RealDate),
    perf: performance.now.bind(performance),
    random: Math.random.bind(Math),
    bytes: (bytes) => realCrypto().bytes(bytes),
    uuid: () => realCrypto().uuid(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    digest: (data) => realCrypto().crypto.subtle.digest("SHA-256", data),
  };
  live = source;
  values = evaluation ? fixedValues(evaluation, source) : source;
  const journal = (): EffectJournal | undefined => {
    const found = current.getStore();
    return found?.open ? found : undefined;
  };
  // Async, as the original is: input that `Request` refuses rejects the returned promise instead of throwing.
  globalThis.fetch = async (input, init) => {
    const found = journal();
    return found ? found.fetch(new Request(input, init)) : source.fetch(input, init);
  };
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    journal()?.setTimeout(() => callback(...args), Number(ms) || 0) ?? source.setTimeout(callback, ms, ...args)) as typeof setTimeout;
  globalThis.clearTimeout = (id) => {
    if (id !== undefined) current.getStore()?.clearTimeout(id);
    source.clearTimeout(id);
  };
  const now = () => journal()?.value("now", values!.now) ?? values!.now();
  // Proxies keep `instanceof` true for objects made before the wrap, and the static methods.
  globalThis.Date = new Proxy(RealDate, {
    get: (target, key, receiver) => (key === "now" ? now : Reflect.get(target, key, receiver)),
    construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget),
    apply: (target, self, args) => (args.length === 0 ? new RealDate(now()).toString() : Reflect.apply(target, self, args)),
  });
  performance.now = () => journal()?.value("perf", values!.perf) ?? values!.perf();
  Math.random = () => journal()?.value("random", values!.random) ?? values!.random();
  const getRandomValues: Crypto["getRandomValues"] = (view) => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const found = journal();
    if (found) bytes.set(unbase64(found.value("bytes", () => base64(values!.bytes(new Uint8Array(bytes.length))))));
    else values!.bytes(bytes);
    return view;
  };
  const wrapCrypto = (crypto: Crypto) => {
    crypto.getRandomValues = getRandomValues;
    crypto.randomUUID = () => journal()?.value("uuid", values!.uuid) ?? values!.uuid();
  };
  // A collection during a run would make a rerun differ: what the run holds weakly stays until it ends, and
  // finalizers wait until no run is open.
  globalThis.WeakRef = new Proxy(WeakRef, {
    construct: (target, args, newTarget) => {
      journal()?.pin(args[0]);
      return Reflect.construct(target, args, newTarget);
    },
  });
  globalThis.FinalizationRegistry = new Proxy(FinalizationRegistry, {
    construct: (target, [cleanup, ...rest], newTarget) => {
      const deferring = typeof cleanup === "function"
        ? (held: unknown) => (openJournals > 0 ? void finalizers.push(() => cleanup(held)) : cleanup(held))
        : cleanup;
      return Reflect.construct(target, [deferring, ...rest], newTarget);
    },
  });
};

/** Ends the fixed values of the modules' evaluation: from now on, clock and random values are live. */
export const evaluated = (): void => {
  values = live;
};

/** What the core hands a journaled action: its run, its place in the run, and what an earlier run of it recorded. */
export interface EffectScope {
  /**
   * The run the action is part of, unlike any run of another store; it stays the same across a timer's retries.
   */
  readonly run: string;
  /** The action's place in the run, which with a fetch's position makes that fetch's idempotency key. */
  readonly path: string;
  readonly recorded: readonly EffectRecord[];
  readonly retry: Required<FetchRetry>;
  readonly check?: true;
}

const FIRST_RETRY_MS = 250;
const LONGEST_RETRY_MS = 30_000;

/** How long `retry-after` asks to wait, in milliseconds, if it holds seconds or a date. */
const retryAfter = (response: Response, now: number): number | undefined => {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
};

/** How a journal reaches the core. */
export interface EffectHost {
  /** Journals `record`, with the body of its response in `apart` when that is too long to keep in it. */
  record(record: EffectRecord, apart?: string): void;
  /** The body kept apart from the `position`-th record of the scope. */
  body(position: number): Promise<string>;
  /** Reports how the rerun of a replay check differs from what it replays. */
  mismatch(detail: string): void;
}

/**
 * The effects of one journaled action. It replays what an earlier run recorded while the action asks for the same
 * things in the same order; from the first difference, everything runs for real and is recorded.
 */
export class EffectJournal {
  #open = true;
  /** Recorded fetches by call position, and the order they completed in. */
  readonly #fetches = new Map<
    number,
    { readonly record: Extract<EffectRecord, { kind: "fetch" }>; readonly rank: number; readonly position: number }
  >();
  /** Recorded timer firings by call position, and their place in the completion order. */
  readonly #timers = new Map<number, { readonly ms: number; readonly rank: number }>();
  #timerCalls = 0;
  /** Replayed timers that have not fired yet, with their rank. */
  readonly #replayedTimers = new Map<unknown, number>();
  /** Replayed timers that fired and wait for their turn; clearing one takes it out, so it does not call back. */
  readonly #firedTimers = new Set<unknown>();
  /** Recorded clock and random values not read yet. */
  #values: NondetValue[] = [];
  /** Recorded values the action read back. */
  #consumed = 0;
  #diverged = false;
  #calls = 0;
  /** Values read since the last record, recorded before the next outside effect or commit. */
  #unrecorded: NondetValue[] = [];
  /** Ranks of the replayed effects the action started, which keep later ones from going first until they go. */
  readonly #reserved = new Set<number>();
  /** Replayed effects at their turn, by rank. */
  readonly #waiting = new Map<number, () => void>();
  #pumping = false;
  readonly #scope: EffectScope;
  readonly #host: EffectHost;
  /** What the action made weak references to, held until it ends. */
  readonly #pinned = new Set<unknown>();

  constructor(scope: EffectScope, host: EffectHost) {
    this.#scope = scope;
    this.#host = host;
    openJournals++;
    let rank = 0;
    for (const [position, recorded] of scope.recorded.entries()) {
      switch (recorded.kind) {
        case "values":
          this.#values.push(...recorded.values);
          break;
        case "timer":
          this.#timers.set(recorded.call, { ms: recorded.ms, rank: rank++ });
          break;
        case "fetch":
          this.#fetches.set(recorded.call, { record: recorded, rank: rank++, position });
          break;
        case "diverge":
          // A rerun read back only this much before it went its own way; what follows is what it saw instead.
          this.#values.length = recorded.values;
          for (const call of this.#fetches.keys()) if (call >= recorded.fetches) this.#fetches.delete(call);
          for (const call of this.#timers.keys()) if (call >= recorded.timers) this.#timers.delete(call);
      }
    }
  }

  get open(): boolean {
    return this.#open;
  }

  /** Runs `work` with this journal as the current one. */
  run<Result>(work: () => Result): Result {
    return current.run(this, work);
  }

  /** Records the values read so far. Requests keep their order, so this lands before the request that follows it. */
  flush(): void {
    if (!this.#open || this.#unrecorded.length === 0) return;
    const values = this.#unrecorded;
    this.#unrecorded = [];
    this.#host.record({ kind: "values", values });
  }

  /**
   * Ends the journal with the action: code it left running sees the originals from now on. Values read after its
   * last commit shaped nothing that lasts, so they are not recorded.
   */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#unrecorded = [];
    this.#pinned.clear();
    if (--openJournals > 0) return;
    for (const finalize of finalizers.splice(0)) {
      try {
        finalize();
      } catch (error) {
        console.error("days: a finalizer threw", error);
      }
    }
  }

  pin(target: unknown): void {
    this.#pinned.add(target);
  }

  value<Value extends NondetValue[1]>(tag: NondetValue[0], read: () => Value): Value {
    if (!this.#diverged && this.#values.length > 0) {
      const [recordedTag, recorded] = this.#values[0]!;
      if (recordedTag === tag) {
        this.#values.shift();
        this.#consumed++;
        return recorded as Value;
      }
      this.#diverge(`it read a ${tag} value where the first run read a ${recordedTag} one`);
    }
    const value = read();
    this.#unrecorded.push([tag, value] as NondetValue);
    return value;
  }

  /**
   * A timer of the action. One the earlier run saw fire, with the same delay, fires again in its place in the
   * completion order, without waiting; any other waits for real and is journaled when it fires.
   */
  setTimeout(fire: () => void, ms: number): ReturnType<typeof setTimeout> {
    const call = this.#timerCalls++;
    const recorded = this.#diverged ? undefined : this.#timers.get(call);
    if (recorded && recorded.ms === ms) {
      this.#reserved.add(recorded.rank);
      const id: ReturnType<typeof setTimeout> = live!.setTimeout(() => {
        this.#replayedTimers.delete(id);
        this.#firedTimers.add(id);
        void this.#turn(recorded.rank).then(() => {
          if (this.#firedTimers.delete(id)) fire();
        });
      }, 0);
      this.#replayedTimers.set(id, recorded.rank);
      return id;
    }
    if (recorded) this.#diverge(`its timer ${call} waits ${ms} ms where the first run's waited ${recorded.ms} ms`);
    if (this.#scope.check) {
      // The first run did not see it fire, so it waits as long as it asks, and firing before the action ends is a
      // difference. Once the rerun differs, it fires at once, so the rerun ends.
      return live!.setTimeout(() => {
        if (this.#open && !this.#diverged) this.#diverge(`its timer ${call} fired, which the first run's did not`);
        fire();
      }, this.#diverged ? 0 : ms);
    }
    return live!.setTimeout(() => {
      if (this.#open) {
        this.flush();
        this.#host.record({ kind: "timer", call, ms });
      }
      fire();
    }, ms);
  }

  /** Takes a cleared replayed timer out of the completion order, or keeps it from calling back once its turn comes. */
  clearTimeout(id: unknown): void {
    this.#firedTimers.delete(id);
    const rank = this.#replayedTimers.get(id);
    if (rank === undefined) return;
    this.#replayedTimers.delete(id);
    this.#release(rank);
  }

  async fetch(request: Request): Promise<Response> {
    const call = this.#calls++;
    const recorded = this.#diverged ? undefined : this.#fetches.get(call);
    // Held from the call on, so no later effect goes first while this one hashes its request or reads its body.
    if (recorded) this.#reserved.add(recorded.rank);
    let fingerprint: string;
    try {
      // The journal's own work is not the action's: what fetch reads inside, such as Node's clock, goes unrecorded.
      fingerprint = await outsideEffects(() => this.#fingerprint(request.clone()));
      if (recorded && !this.#diverged) {
        if (recorded.record.fingerprint === fingerprint) {
          const { response } = recorded.record;
          const body = unbase64(response.body ?? await this.#host.body(recorded.position));
          await this.#turn(recorded.rank);
          return responseOf(response, body);
        }
        this.#diverge(`its fetch ${call} sends another request than the first run's: ${request.method} ${request.url}`);
      }
    } finally {
      if (recorded) this.#release(recorded.rank);
    }
    if (this.#scope.check) {
      const detail = `its fetch ${call} sends ${request.method} ${request.url}, which the first run did not`;
      this.#host.mismatch(detail);
      throw new ActorRuntimeError(`The replay check stopped the rerun: ${detail}`);
    }
    this.flush();
    // A key the app set says its server acts on the request once, however often it gets it.
    const keyed = request.headers.has("idempotency-key");
    // A server that keeps idempotency keys answers a run that goes again, or a timer's retry, without acting twice.
    if (!keyed) request.headers.set("idempotency-key", await this.#idempotencyKey(call));
    const response = await outsideEffects(() => this.#send(request, keyed || idempotentMethods.has(request.method)));
    const body = new Uint8Array(await outsideEffects(() => response.arrayBuffer()));
    const encoded = base64(body);
    const apart = encoded.length > APART_LENGTH;
    const kept: RecordedResponse = {
      url: response.url, status: response.status, statusText: response.statusText, headers: [...response.headers],
      ...(apart ? {} : { body: encoded }),
    };
    if (this.#open) this.#host.record({ kind: "fetch", call, fingerprint, response: kept }, apart ? encoded : undefined);
    return responseOf(kept, body);
  }

  /**
   * Sends `request`, retrying the failures the policy names, and answers with the response the action sees. A
   * request that got no response is sent again only if it is `resendable`: the server may have acted on it.
   */
  async #send(request: Request, resendable: boolean): Promise<Response> {
    const { retries, network, statuses } = this.#scope.retry;
    for (let attempt = 0; ; attempt++) {
      const backoff = FIRST_RETRY_MS * 2 ** attempt;
      let response: Response;
      try {
        response = await live!.fetch(request.clone());
      } catch (error) {
        // fetch rejects a request that got no response with a TypeError, and an aborted one with an AbortError.
        const lost = error instanceof TypeError && !request.signal.aborted;
        if (!network || !resendable || !lost || attempt >= retries) throw error;
        await this.#sleep(Math.min(backoff, LONGEST_RETRY_MS));
        continue;
      }
      if (attempt >= retries || !statuses.includes(response.status)) return response;
      const wait = retryAfter(response, live!.now()) ?? Math.min(backoff, LONGEST_RETRY_MS);
      if (wait > LONGEST_RETRY_MS) return response;
      await response.body?.cancel();
      await this.#sleep(wait);
    }
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => live!.setTimeout(resolve, ms));
  }

  #diverge(detail: string): void {
    if (this.#scope.check) this.#host.mismatch(detail);
    // A later run replays what this one read back, then what it records from here, not what the earlier run did.
    else if (this.#open) {
      this.#host.record({ kind: "diverge", fetches: this.#calls, timers: this.#timerCalls, values: this.#consumed });
    }
    this.#diverged = true;
    this.#values = [];
    this.#fetches.clear();
    for (const resolve of this.#waiting.values()) resolve();
    this.#waiting.clear();
    this.#reserved.clear();
  }

  /**
   * Waits until the replayed effects that completed before this one in the earlier run, and that this run started,
   * have taken their turn, one per macrotask, so code that raced them sees the same winner. An effect the run has
   * not started by then is skipped.
   */
  #turn(rank: number): Promise<void> {
    // The run went its own way, which ended the order.
    if (!this.#reserved.has(rank)) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiting.set(rank, resolve);
      this.#pump();
    });
  }

  /** Gives up the turn of a replayed effect that will not take it, such as a cleared timer. */
  #release(rank: number): void {
    if (this.#reserved.delete(rank)) this.#pump();
  }

  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    live!.setTimeout(() => {
      this.#pumping = false;
      if (this.#reserved.size === 0) return;
      const next = Math.min(...this.#reserved);
      const resolve = this.#waiting.get(next);
      // The effect has not reached its turn yet: it pumps when it does, or when it gives the turn up.
      if (!resolve) return;
      this.#waiting.delete(next);
      this.#reserved.delete(next);
      resolve();
      this.#pump();
    }, 0);
  }

  async #fingerprint(request: Request): Promise<string> {
    const body = await live!.digest(await request.arrayBuffer());
    const headers = [...request.headers].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    // Hashed, so the journal keeps no credentials the request carried.
    const text = JSON.stringify([request.method, request.url, headers, hex(body)]);
    return hex(await live!.digest(new TextEncoder().encode(text)));
  }

  async #idempotencyKey(call: number): Promise<string> {
    const { run, path } = this.#scope;
    // Hashed, so the server learns nothing of the actor or its fields.
    return hex(await live!.digest(new TextEncoder().encode(JSON.stringify([run, path, call]))));
  }
}

const responseOf = (recorded: RecordedResponse, body: Uint8Array): Response => {
  const headers = new Headers();
  for (const [name, value] of recorded.headers) headers.append(name, value);
  const response = new Response(nullBody.has(recorded.status) ? null : body, {
    status: recorded.status, statusText: recorded.statusText, headers,
  });
  Object.defineProperty(response, "url", { value: recorded.url });
  return response;
};

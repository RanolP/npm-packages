// The outside effects of a journaled action: fetch calls, and the clock and random values its code read. A run that
// goes again after a restart replays them from the journal, so it sees what the first run saw and sends nothing
// twice, until its code asks for something the first run did not.
import { AsyncLocalStorage } from "node:async_hooks";
import type { EffectRecord, FetchRetry, NondetValue, RecordedResponse } from "../protocol.js";

/** The journal of the running action, read by the global wrappers. */
const current = new AsyncLocalStorage<EffectJournal | undefined>();

/** Runs `work` outside any action's journal, as code the action calls into but that is not the action's own. */
export const outsideEffects = <Result>(work: () => Result): Result => current.run(undefined, work);

/** Statuses whose response has no body. */
const nullBody = new Set([204, 205, 304]);

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const base64 = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

const unbase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

interface Live {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly perf: () => number;
  readonly random: () => number;
  readonly bytes: typeof crypto.getRandomValues;
  readonly uuid: () => `${string}-${string}-${string}-${string}-${string}`;
  readonly setTimeout: typeof setTimeout;
  readonly digest: (data: ArrayBuffer | Uint8Array) => Promise<ArrayBuffer>;
}

let live: Live | undefined;

/**
 * Wraps the isolate's fetch, clock and random sources once, so that code running under a journal goes through it.
 * Code under no journal gets the originals.
 */
export const installEffects = (): void => {
  if (live) return;
  const { crypto, performance } = globalThis;
  const RealDate = Date;
  const source: Live = {
    fetch: globalThis.fetch.bind(globalThis),
    now: RealDate.now.bind(RealDate),
    perf: performance.now.bind(performance),
    random: Math.random.bind(Math),
    bytes: crypto.getRandomValues.bind(crypto),
    uuid: crypto.randomUUID.bind(crypto),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    digest: (data) => crypto.subtle.digest("SHA-256", data),
  };
  live = source;
  const journal = (): EffectJournal | undefined => {
    const found = current.getStore();
    return found?.open ? found : undefined;
  };
  globalThis.fetch = (input, init) => journal()?.fetch(new Request(input, init)) ?? source.fetch(input, init);
  const now = () => journal()?.value("now", source.now) ?? source.now();
  // A proxy keeps `instanceof Date` true for dates made before the wrap, and Date's static methods.
  globalThis.Date = new Proxy(RealDate, {
    get: (target, key, receiver) => (key === "now" ? now : Reflect.get(target, key, receiver)),
    construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget),
    apply: (target, self, args) => (args.length === 0 ? new RealDate(now()).toString() : Reflect.apply(target, self, args)),
  });
  performance.now = () => journal()?.value("perf", source.perf) ?? source.perf();
  Math.random = () => journal()?.value("random", source.random) ?? source.random();
  const getRandomValues: typeof crypto.getRandomValues = (view) => {
    const found = journal();
    if (!found) return source.bytes(view);
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    bytes.set(unbase64(found.value("bytes", () => base64(source.bytes(new Uint8Array(bytes.length))))));
    return view;
  };
  crypto.getRandomValues = getRandomValues;
  crypto.randomUUID = () => journal()?.value("uuid", source.uuid) ?? source.uuid();
};

/** What the core hands a journaled action: its run, its place in the run, and what an earlier run of it recorded. */
export interface EffectScope {
  /** The run the action is part of; it stays the same across a timer's retries. */
  readonly run: string;
  /** The action's place in the run, which with a fetch's position makes that fetch's idempotency key. */
  readonly path: string;
  readonly recorded: readonly EffectRecord[];
  readonly retry: Required<FetchRetry>;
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

/**
 * The effects of one journaled action. It replays what an earlier run recorded while the action asks for the same
 * things in the same order; from the first difference, everything runs for real and is recorded.
 */
export class EffectJournal {
  #open = true;
  /** Recorded fetches by call position, and the order they completed in. */
  readonly #fetches = new Map<number, { readonly record: Extract<EffectRecord, { kind: "fetch" }>; readonly rank: number }>();
  /** Recorded clock and random values not read yet. */
  #values: NondetValue[] = [];
  #diverged = false;
  #calls = 0;
  /** Values read since the last record, recorded before the next outside effect or commit. */
  #unrecorded: NondetValue[] = [];
  /** Replayed fetches waiting for their turn, by the order they completed in. */
  readonly #waiting = new Map<number, () => void>();
  #nextRank = 0;
  #pumping = false;
  readonly #scope: EffectScope;
  readonly #record: (record: EffectRecord) => void;

  constructor(scope: EffectScope, record: (record: EffectRecord) => void) {
    this.#scope = scope;
    this.#record = record;
    let rank = 0;
    for (const recorded of scope.recorded) {
      if (recorded.kind === "values") this.#values.push(...recorded.values);
      else if (!this.#fetches.has(recorded.call)) this.#fetches.set(recorded.call, { record: recorded, rank: rank++ });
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
    this.#record({ kind: "values", values });
  }

  /**
   * Ends the journal with the action: code it left running sees the originals from now on. Values read after its
   * last commit shaped nothing that lasts, so they are not recorded.
   */
  close(): void {
    this.#open = false;
    this.#unrecorded = [];
  }

  value<Value extends NondetValue[1]>(tag: NondetValue[0], read: () => Value): Value {
    if (!this.#diverged && this.#values.length > 0) {
      const [recordedTag, recorded] = this.#values[0]!;
      if (recordedTag === tag) {
        this.#values.shift();
        return recorded as Value;
      }
      this.#diverge();
    }
    const value = read();
    this.#unrecorded.push([tag, value] as NondetValue);
    return value;
  }

  async fetch(request: Request): Promise<Response> {
    const call = this.#calls++;
    const fingerprint = await this.#fingerprint(request.clone());
    const recorded = this.#diverged ? undefined : this.#fetches.get(call);
    if (recorded && recorded.record.fingerprint === fingerprint) {
      await this.#turn(recorded.rank);
      return responseOf(recorded.record.response);
    }
    if (recorded) this.#diverge();
    this.flush();
    // A server that keeps idempotency keys answers a run that goes again, or a timer's retry, without acting twice.
    if (!request.headers.has("idempotency-key")) request.headers.set("idempotency-key", await this.#idempotencyKey(call));
    const response = await this.#send(request);
    const body = new Uint8Array(await response.arrayBuffer());
    const kept: RecordedResponse = {
      url: response.url, status: response.status, statusText: response.statusText, headers: [...response.headers], body: base64(body),
    };
    if (this.#open) this.#record({ kind: "fetch", call, fingerprint, response: kept });
    return responseOf(kept);
  }

  /** Sends `request`, retrying the failures the policy names, and answers with the response the action sees. */
  async #send(request: Request): Promise<Response> {
    const { retries, network, statuses } = this.#scope.retry;
    for (let attempt = 0; ; attempt++) {
      const backoff = FIRST_RETRY_MS * 2 ** attempt;
      let response: Response;
      try {
        response = await live!.fetch(request.clone());
      } catch (error) {
        if (!network || attempt >= retries || request.signal.aborted) throw error;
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

  #diverge(): void {
    this.#diverged = true;
    this.#values = [];
    this.#fetches.clear();
    for (const resolve of this.#waiting.values()) resolve();
    this.#waiting.clear();
  }

  /**
   * Waits until the replayed fetches that completed before this one in the earlier run have resolved, one per
   * macrotask, so code that raced them sees the same winner. A fetch the replay has not started by then is skipped.
   */
  #turn(rank: number): Promise<void> {
    return new Promise((resolve) => {
      this.#waiting.set(rank, resolve);
      this.#pump();
    });
  }

  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    live!.setTimeout(() => {
      this.#pumping = false;
      if (this.#waiting.size === 0) return;
      if (!this.#waiting.has(this.#nextRank)) this.#nextRank = Math.min(...this.#waiting.keys());
      const resolve = this.#waiting.get(this.#nextRank)!;
      this.#waiting.delete(this.#nextRank++);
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

const responseOf = (recorded: RecordedResponse): Response => {
  const headers = new Headers();
  for (const [name, value] of recorded.headers) headers.append(name, value);
  const response = new Response(nullBody.has(recorded.status) ? null : unbase64(recorded.body), {
    status: recorded.status, statusText: recorded.statusText, headers,
  });
  Object.defineProperty(response, "url", { value: recorded.url });
  return response;
};

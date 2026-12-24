import { Actor, action, actor, state, type Timer } from "@mekakucity/actors";

/** What a call saw: the clock and random values it read before its request, and what the server answered. */
export type Seen = {
  readonly stamp: number;
  readonly nonce: string;
  readonly random: number;
  readonly answer: { readonly request: number };
};

/**
 * Clock and random values read while the module evaluates, in each isolate that evaluates it. Reading `crypto` here
 * keeps the bundle from being snapshotted, so every isolate evaluates it and the test sees the values the bundle fixes,
 * and the live `crypto` ones.
 */
const loaded = { at: Date.now(), nonce: crypto.randomUUID(), random: Math.random() };

/** Runs of `countRuns` in this isolate so far: module state, which a fresh isolate starts without. */
let runs = 0;

@actor("days/test/Caller")
export class Caller extends Actor<Caller, {}> {
  @state accessor ring: Timer<Caller> | null = null;
  @state accessor seen: Seen[] = [];

  /** Has a timer post to `url`; its first attempt fails after the request. */
  @action async ringFlaky(url: string) {
    this.ring = this.asRef.postThenFailOnce.schedule({ after: { ms: 0 } }, url);
  }

  /** Has a timer post to `url` once, at `at`. */
  @action async ringAt(url: string, at: number) {
    this.ring = this.asRef.post.schedule({ at: new Date(at) }, url);
  }

  @action async post(url: string) {
    await this.#post(url);
  }

  @state accessor outcomes: (number | string)[] = [];

  /** Sends one request as `init` says, and keeps the status it got, or the name of the error it failed with. */
  @action async request(url: string, init: { readonly method: string; readonly headers?: Record<string, string> }) {
    try {
      this.outcomes = [...this.outcomes, (await fetch(url, init)).status];
    } catch (error) {
      this.outcomes = [...this.outcomes, (error as Error).name];
    }
  }

  @action async postThenFailOnce(url: string) {
    await this.#post(url);
    if (this.ring!.attempt === 0) throw new Error("first attempt fails");
  }

  /** Posts to `url`, then waits until `until`, so a runtime that stops before then stops during it. */
  @action async postThenWait(url: string, until: number) {
    await this.#post(url);
    if (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, until - Date.now()));
  }

  @state accessor counted: number[] = [];

  @action async countRuns() {
    this.counted = [...this.counted, ++runs];
  }

  @action async loaded() {
    return loaded;
  }

  /** Whether a weak reference and a finalization registry made in this action behave as the built-in ones. */
  @action async holdWeakly() {
    const target = {};
    const ref = new WeakRef(target);
    const registry = new FinalizationRegistry(() => {});
    registry.register(target, "held");
    return ref instanceof WeakRef && ref.deref() === target && registry instanceof FinalizationRegistry;
  }

  @state accessor weakly: boolean | null = null;

  @action async recordHoldWeakly() {
    this.weakly = await this.holdWeakly();
  }

  @state accessor winners: string[] = [];

  /**
   * Races a request to `url` against a 100 ms timer, keeps which came first once the request finished too, then
   * waits until `until`.
   */
  @action async raceThenWait(url: string, until: number) {
    const request = fetch(url).then(() => "fetch");
    const winner = await Promise.race([request, new Promise<string>((resolve) => setTimeout(() => resolve("timer"), 100))]);
    await request;
    this.winners = [...this.winners, winner];
    if (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, until - Date.now()));
  }

  @state accessor key: string | null = null;

  /** Keeps a key `crypto.subtle` made, which comes from a random source the journal does not capture. */
  @action async makeKey() {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt"]);
    this.key = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("raw", key))));
  }

  @action async read(): Promise<Seen[]> {
    return this.seen;
  }

  async #post(url: string): Promise<void> {
    const stamp = Date.now();
    const nonce = crypto.randomUUID();
    const random = Math.random();
    const response = await fetch(url, { method: "POST", body: JSON.stringify({ stamp, nonce, random }) });
    this.seen = [...this.seen, { stamp, nonce, random, answer: await response.json() as Seen["answer"] }];
  }
}

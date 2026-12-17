import { Actor, action, actor, state, type ActorRef } from "@mekakucity/actors";

// Counts module evaluations per isolate: every actor gets its own.
let evaluations = 0;
evaluations += 1;
// Tells isolates apart. Made on first use: a value made while the module evaluates is in the startup
// snapshot, so every isolate would share it.
let isolate: string | undefined;

@actor("days/test/Counter")
export class Counter extends Actor<Counter, { start: number }> {
  @state accessor count = this.input.start;

  @action
  async add(amount: number): Promise<number> {
    this.count += amount;
    return this.count;
  }

  @action
  async evaluations(): Promise<number> {
    return evaluations;
  }

  @action
  async isolate(): Promise<string> {
    return (isolate ??= crypto.randomUUID());
  }

  /** Adds 1000, then runs without awaiting for `ms` before it can commit. */
  @action
  async spin(ms: number): Promise<number> {
    this.count += 1000;
    const end = Date.now() + ms;
    while (Date.now() < end);
    return this.count;
  }

  /** Adds 1000, then waits `ms` before it can commit, or forever with no `ms`, on a promise nothing settles. */
  @action
  async stall(ms?: number): Promise<number> {
    this.count += 1000;
    await new Promise((resolve) => ms === undefined || setTimeout(resolve, ms));
    return this.count;
  }

  /** The body `url` answers, fetched from the actor's isolate. */
  @action
  async fetch(url: string): Promise<string> {
    console.log("fetching", url);
    return (await fetch(url, { headers: { "x-from": "actor" } })).text();
  }

  @action
  async addThenFail(amount: number): Promise<never> {
    this.count += amount;
    throw new RangeError(`refused ${amount}`);
  }

  /**
   * Adds 1, has `other` add 5, adds 10, and then waits until `until`, so a runtime that stops before then stops
   * during it.
   */
  @action
  async relay(other: ActorRef<Counter>, until: number): Promise<number> {
    this.count += 1;
    await other.add(5);
    this.count += 10;
    await other.add(0);
    if (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, until - Date.now()));
    return this.count;
  }

  @action
  async addAcross(amount: number, other: ActorRef<Counter>): Promise<number> {
    this.count += amount;
    return other.add(amount);
  }
}

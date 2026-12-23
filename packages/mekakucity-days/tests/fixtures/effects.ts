import { Actor, action, actor, state, type Timer } from "@mekakucity/actors";

/** What a call saw: the clock and random values it read before its request, and what the server answered. */
export type Seen = {
  readonly stamp: number;
  readonly nonce: string;
  readonly random: number;
  readonly answer: { readonly request: number };
};

@actor("days/test/Caller")
export class Caller extends Actor<Caller, {}> {
  @state accessor ring: Timer<Caller> | null = null;
  @state accessor seen: Seen[] = [];

  /** Has a timer post to `url`; its first attempt fails after the request. */
  @action async ringFlaky(url: string) {
    this.ring = this.asRef.postThenFailOnce.schedule({ after: { ms: 0 } }, url);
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

import { expectTypeOf, test } from "vitest";
import { Actor, action, state } from "../src/index.js";
import type { Cloneable, Timer } from "../src/index.js";

class Playlist extends Actor<Playlist, {}> {
  @state accessor advanceAt: Timer<this, "advance"> | null = null;
  @state accessor next: Timer<this> | null = null;
  @state accessor named: Timer<Playlist> | null = null;

  @action async advance(): Promise<void> {}
  @action async record(value: string, times: number): Promise<number> { return times; }

  @action async arm(): Promise<void> {
    this.advanceAt = this.asRef.advance.schedule({ at: new Date() });
    this.next = this.asRef.record.schedule({ after: { ms: 150 } }, "late", 2);
    this.next = this.asRef.advance.schedule({ after: { ms: 0 } });
    this.named = this.asRef.record.schedule({ after: { ms: 1 } }, "x", 1);
    this.advanceAt = null;
    // @ts-expect-error a field narrowed to advance does not take a timer of another action.
    this.advanceAt = this.asRef.record.schedule({ after: { ms: 1 } }, "x", 1);
    // @ts-expect-error timer params are checked against the action.
    this.asRef.record.schedule({ after: { ms: 1 } }, 1, "x");
    // @ts-expect-error a schedule takes exactly one timing form.
    this.asRef.advance.schedule({ after: { ms: 1 }, at: new Date() });
    // @ts-expect-error after takes an object of milliseconds.
    this.asRef.advance.schedule({ after: 1 });
    // @ts-expect-error a timer is a value, not a builder.
    this.asRef.advance.schedule({ after: { ms: 1 } }).runDetached();
    // @ts-expect-error an awaited call to the actor's own action would reenter it.
    void this.asRef.advance.runIdempotently({ key: "a" });
  }
}

test("a timer names its action, params, due time and failed attempts", () => {
  const timer = null as unknown as Timer<Playlist, "record">;
  expectTypeOf(timer.$timer).toEqualTypeOf<"record">();
  expectTypeOf(timer.params).toEqualTypeOf<readonly Cloneable[]>();
  expectTypeOf(timer.at).toEqualTypeOf<number>();
  expectTypeOf(timer.attempt).toEqualTypeOf<number>();
});

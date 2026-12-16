import { Actor, action, actor, state, type ActorRef } from "@mekakucity/actors";

// Counts module evaluations per isolate: every actor gets its own.
let evaluations = 0;
evaluations += 1;
// Tells isolates apart.
const isolate = crypto.randomUUID();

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
    return isolate;
  }

  @action
  async addThenFail(amount: number): Promise<never> {
    this.count += amount;
    throw new RangeError(`refused ${amount}`);
  }

  @action
  async addAcross(amount: number, other: ActorRef<Counter>): Promise<number> {
    this.count += amount;
    return other.add(amount);
  }
}

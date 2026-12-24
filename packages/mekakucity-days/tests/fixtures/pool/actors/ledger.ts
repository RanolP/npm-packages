import { Actor, action, actor, state, type Timer } from "@mekakucity/actors";
import { rate } from "./rate.js";

@actor("days/pool/Ledger")
export class Ledger extends Actor<Ledger, { start: number }> {
  @state accessor total = this.input.start;
  @state accessor reminder: Timer<Ledger> | null = null;

  @action
  async add(amount: number): Promise<number> {
    this.total += amount * rate();
    return this.total;
  }

  @action
  async note(): Promise<string> {
    return (await fetch("https://example.com/note")).text();
  }

  /** Adds `amount` a minute from now. */
  @action
  async addLater(amount: number): Promise<void> {
    this.reminder = this.asRef.add.schedule({ after: { ms: 60_000 } }, amount);
  }

  /** Adds `amount` in a detached delivery. */
  @action
  async addDetached(amount: number): Promise<void> {
    this.asRef.add.runDetached(amount);
  }

  @action
  async summary(): Promise<{ total: number; tags: string[] }> {
    return { total: this.total, tags: ["ledger"] };
  }
}

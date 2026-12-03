import "@mekakucity/actors/polyfill";
import { Actor, action, actor, state } from "@mekakucity/actors";

// Client-side type of the Ledger the demo bundle serves; the same type id routes calls to it.
@actor("Ledger")
export class Ledger extends Actor<Ledger, { initial?: number }> {
  @state accessor total = this.input.initial ?? 0;
  @action async add(value: number): Promise<number> {
    this.total += value;
    return this.total;
  }
  @action async read(): Promise<number> {
    return this.total;
  }
}

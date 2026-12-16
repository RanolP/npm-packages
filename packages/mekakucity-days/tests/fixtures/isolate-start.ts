import { Actor, action, actor } from "@mekakucity/actors";

@actor("days/test/Start")
export class Start extends Actor<Start, {}> {
  @action async random(): Promise<number> {
    return Math.random();
  }

  @action async ticks(): Promise<number> {
    return (globalThis as { ticks?: number }).ticks ?? 0;
  }

  /** Resolves through an isolate timer. */
  @action async waited(ms: number): Promise<number> {
    const start = Date.now();
    await new Promise((resolve) => setTimeout(resolve, ms));
    return Date.now() - start;
  }
}

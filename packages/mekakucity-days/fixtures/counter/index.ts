import "@mekakucity/actors/polyfill";
import { Actor, action, actor, state } from "@mekakucity/actors";
import { createActorRuntime, describeActorTarget, type DaysActorRuntime } from "../../src/index.js";

let calls = 0;

@actor("Counter")
class Counter extends Actor<Counter, Record<string, never>> {
  @state accessor count = 0;

  @action async increment(): Promise<number> {
    await Promise.resolve();
    void this.asRef;
    calls += 1;
    this.count += 1;
    return this.count;
  }

  @action async moduleCalls(): Promise<number> {
    return calls;
  }
}

let runtime: DaysActorRuntime | undefined;

Object.assign(globalThis, {
  __daysDescribe: describeActorTarget,
  __daysCreate: (type: string, id: string): void => {
    runtime = createActorRuntime(type, id);
  },
  __daysInvoke: (actionName: string, args: unknown[]): Promise<unknown> => {
    if (!runtime) throw new Error("Days actor runtime has not been created");
    return runtime.invoke(actionName, args);
  },
});

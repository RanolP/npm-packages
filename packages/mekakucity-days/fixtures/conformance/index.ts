import "@mekakucity/actors/polyfill";
import { createActorRuntime, describeActorTarget, type DaysActorRuntime } from "../../src/index.js";
import * as actors from "./actors.js";

let runtime: DaysActorRuntime | undefined;

Object.assign(globalThis, {
  // Keeps the actor classes (and their registrations) out of tree shaking.
  __conformanceActors: actors,
  __daysDescribe: describeActorTarget,
  __daysCreate: (type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array): void => {
    runtime = createActorRuntime(type, id, snapshot, input);
  },
  __daysCapture: (): Uint8Array => {
    if (!runtime) throw new Error("Days actor runtime has not been created");
    return runtime.captureState();
  },
  __daysInvoke: (actionName: string, args: unknown[]): Promise<unknown> => {
    if (!runtime) throw new Error("Days actor runtime has not been created");
    return runtime.invoke(actionName, args);
  },
});

export default {
  async fetch(): Promise<Response> {
    return new Response("conformance app");
  },
};

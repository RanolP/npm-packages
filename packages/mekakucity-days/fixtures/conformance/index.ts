import "@mekakucity/actors/polyfill";
import { createActorRuntime, describeActorTarget, type KatsudouActorRuntime } from "../../src/index.js";
import * as actors from "./actors.js";

let runtime: KatsudouActorRuntime | undefined;

Object.assign(globalThis, {
  // Keeps the actor classes (and their registrations) out of tree shaking.
  __conformanceActors: actors,
  __katsudouDescribe: describeActorTarget,
  __katsudouCreate: (type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array): void => {
    runtime = createActorRuntime(type, id, snapshot, input);
  },
  __katsudouCapture: (): Uint8Array => {
    if (!runtime) throw new Error("Katsudou actor runtime has not been created");
    return runtime.captureState();
  },
  __katsudouInvoke: (actionName: string, args: unknown[]): Promise<unknown> => {
    if (!runtime) throw new Error("Katsudou actor runtime has not been created");
    return runtime.invoke(actionName, args);
  },
});

export default {
  async fetch(): Promise<Response> {
    return new Response("conformance app");
  },
};

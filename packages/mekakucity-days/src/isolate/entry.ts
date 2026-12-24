// Runs inside an actor isolate of the days host. useDays bundles it with the app's actors, so both share one copy
// of @mekakucity/actors; the host calls `globalThis.__days.handle` for every invoke line.
import "@mekakucity/actors/polyfill";
import * as Actors from "@mekakucity/actors";
import { ActorRuntimeError, type ActorContextProvider } from "@mekakucity/actors";
import { decode, encode, errorClassesOf, type Encoded } from "../codec.js";
import type { DoneLine, HostRequest, InvokeBody, InvokeLine, TraceContext } from "../protocol.js";
import { IsolateActorRuntime } from "./actor.js";
import { installEffects, type Evaluation } from "./effects.js";

declare const Deno: { readonly core: { readonly ops: { op_actor_request(body: string): Promise<string> } } };
/** The isolate's spans, from host/app/globals.js. */
const trace = (): { run<Result>(context: TraceContext, callback: () => Result): Result } =>
  (globalThis as unknown as { __daysApp: { trace: ReturnType<typeof trace> } }).__daysApp.trace;

const errorClasses = errorClassesOf(Actors);

const request = async (body: HostRequest): Promise<unknown> => {
  const reply = JSON.parse(await Deno.core.ops.op_actor_request(JSON.stringify(encode(body))));
  if (reply.ok) return decode(reply.value, errorClasses);
  throw decode(reply.error, errorClasses);
};

/** The provider `useDays({ context })` bundled in, if any. */
const contextProvider = (): ActorContextProvider | undefined => {
  const context = (globalThis as { __daysContext?: { module: string; export: string; provider?: Partial<ActorContextProvider> } }).__daysContext;
  if (!context) return undefined;
  if (typeof context.provider?.build !== "function") {
    throw new ActorRuntimeError(`${context.module} has no ActorContextProvider export "${context.export}"`);
  }
  return context.provider as ActorContextProvider;
};

installEffects((globalThis as { __daysEvaluation?: Evaluation }).__daysEvaluation);

/** The bundle calls it once every actor module evaluated. */
export { evaluated } from "./effects.js";

let runtime: IsolateActorRuntime | undefined;

const run = async (actor: string, body: InvokeBody): Promise<unknown> => {
  if (body.init) runtime = new IsolateActorRuntime(body.type, actor, body.init.input, body.init.snapshot, body.init.version, { request, provider: contextProvider() });
  // A fresh isolate, after the actor's last one went over its limits: the runtime loads the actor again.
  if (!runtime) throw Object.assign(new ActorRuntimeError(`Actor ${actor} is not loaded in its isolate`), { isolateLost: "unstarted" });
  if (body.action === undefined) return runtime.state();
  const { action } = body;
  const invoke = () => runtime!.invoke({ ...body, action });
  // Its console lines and fetch calls go under the action's span.
  return body.trace ? trace().run(body.trace, invoke) : invoke();
};

const handle = async (text: string): Promise<string> => {
  const line = JSON.parse(text) as InvokeLine;
  let done: DoneLine;
  try {
    const value = await run(line.actor, decode(line.body, errorClasses) as InvokeBody);
    done = { t: "done", id: line.id, ok: true, value: encode(value) };
  } catch (error) {
    let encoded: Encoded;
    try {
      encoded = encode(error);
    } catch {
      encoded = encode(new ActorRuntimeError(String(error)));
    }
    done = { t: "done", id: line.id, ok: false, error: encoded };
  }
  return JSON.stringify(done);
};

Object.defineProperty(globalThis, "__days", { value: Object.freeze({ handle }) });

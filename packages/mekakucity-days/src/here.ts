import * as Actors from "@mekakucity/actors";
import { ActorRuntimeError, type ActorContextProvider } from "@mekakucity/actors";
import { decode, encode, errorClassesOf } from "./codec.js";
import type { ActorIsolates } from "./core.js";
import { IsolateActorRuntime } from "./isolate/actor.js";
import { installEffects, outsideEffects } from "./isolate/effects.js";
import { encodeError, type HostRequestHandler } from "./link.js";
import type { HostRequest, InvokeBody } from "./protocol.js";

const errorClasses = errorClassesOf(Actors);

/** A value as the other side of a host link would get it. */
const across = <Value>(value: Value): Value => decode(encode(value), errorClasses) as Value;

/** An error as the other side of a host link would get it. */
const acrossError = (error: unknown): unknown => decode(encodeError(error), errorClasses);

/**
 * Runs the actors in this isolate, where their classes are already loaded, as a days host runs each in its own
 * isolate. Every value between an actor and the DaysCore goes through the codec, as it would between processes.
 */
export const actorsHere = (provider: ActorContextProvider | undefined) => (onRequest: HostRequestHandler): ActorIsolates => {
  installEffects();
  const actors = new Map<string, IsolateActorRuntime>();
  const host = (actor: string) => ({
    provider,
    request: (body: HostRequest): Promise<unknown> => {
      let reply: unknown;
      try {
        // Synchronous, so a detach is recorded before the action's next commit. The core's own clock reads and
        // fetches are not the action's effects.
        reply = outsideEffects(() => onRequest(actor, across(body)));
      } catch (error) {
        return Promise.reject(acrossError(error));
      }
      return Promise.resolve(reply).then(across, (error: unknown) => Promise.reject(acrossError(error)));
    },
  });
  return {
    async invoke(actor: string, sent: InvokeBody): Promise<unknown> {
      const body = across(sent);
      try {
        if (body.init) {
          const { input, snapshot, version } = body.init;
          actors.set(actor, new IsolateActorRuntime(body.type, actor, input, snapshot, version, host(actor)));
        }
        const runtime = actors.get(actor);
        if (!runtime) throw new ActorRuntimeError(`Actor ${actor} is not loaded`);
        if (body.action === undefined) return across(runtime.state());
        const { action } = body;
        return across(await runtime.invoke({ ...body, action }));
      } catch (error) {
        throw acrossError(error);
      }
    },
    async forget(ids: readonly string[]): Promise<void> {
      for (const id of ids) actors.delete(id);
    },
    async close(): Promise<void> {
      actors.clear();
    },
  };
};

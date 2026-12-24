// Runs in an app isolate of `days --apps`: the app bundles it with its own copy of @mekakucity/actors.
import { ActorRuntimeError, type ActorContextProvider, type ActorRuntime } from "@mekakucity/actors";
import { DaysCore } from "./core.js";
import { CoreRuntime } from "./core-runtime.js";
import { HostLink } from "./link.js";
import type { DoneLine, FetchRetry, RequestLine } from "./protocol.js";
import { SqlStore, type SqlDatabase } from "./sql-store.js";

type SqlParam = string | number | null;

/** What the days host gives an app isolate whose deploy has actors, as `__daysApp.actors`. */
interface HostActors {
  /** Opens the app's state file, once an earlier version of the app closed it. */
  open(): Promise<void>;
  sql(sql: string, params: readonly SqlParam[], mode: "exec" | "get" | "all" | "run"): unknown;
  closeStore(): void;
  /** Sends a line to the actor isolates. */
  send(line: string): void;
  /** The next line from the actor isolates, or `null` once they are closed. */
  receive(): Promise<string | null>;
  closeActors(): void;
  /** The deploy's `actors.fetchRetry`. */
  readonly fetchRetry?: FetchRetry;
}

const host = (): HostActors => {
  const actors = (globalThis as { __daysApp?: { actors?: HostActors } }).__daysApp?.actors;
  if (!actors) throw new ActorRuntimeError("Actors run in an app of `days --apps` whose deploy has a state file");
  return actors;
};

const database = (actors: HostActors): SqlDatabase => ({
  exec: (sql) => void actors.sql(sql, [], "exec"),
  prepare: (sql) => ({
    get: (...params) => actors.sql(sql, params, "get") ?? undefined,
    all: (...params) => actors.sql(sql, params, "all") as unknown[],
    run: (...params) => actors.sql(sql, params, "run"),
  }),
  close: () => actors.closeStore(),
});

let started: Promise<DaysCore> | undefined;

/** Opens the app's state and starts delivering what it left queued. The host calls it once the app is live. */
const start = (): Promise<DaysCore> => started ??= (async () => {
  const actors = host();
  await actors.open();
  return new DaysCore((onRequest) => {
    const link = new HostLink((line) => actors.send(line), onRequest);
    void (async () => {
      for (let line = await actors.receive(); line !== null; line = await actors.receive()) {
        link.receive(JSON.parse(line) as DoneLine | RequestLine);
      }
      link.fail(new ActorRuntimeError("The app's actor isolates are closed"));
    })();
    return {
      invoke: (actor, body) => link.invoke(actor, body),
      forget: (ids) => link.forget(ids),
      close: async () => actors.closeActors(),
    };
  }, new SqlStore(database(actors)), { ...(actors.fetchRetry ? { fetchRetry: actors.fetchRetry } : {}) });
})();

/** Lets running actions finish, then closes the actor isolates and the state file. The host calls it last. */
const close = async (): Promise<void> => {
  if (!started) return;
  const core = await started.catch(() => undefined);
  if (!core) return;
  await core.drain();
  await core.close();
};

(globalThis as { __daysActors?: unknown }).__daysActors ??= { start, close };

/**
 * The ActorRuntime of this app's actors, in an app of `days --apps`. Call actors inside its `run()`. It waits for
 * the app's state file, which an earlier version of the app may still hold for its last actions.
 *
 * `context` is the app's ActorContextProvider: its `carry()` runs here, and the actor bundle must build
 * `this.ctx` with the same provider.
 */
export const appActorRuntime = async (options: { readonly context?: ActorContextProvider } = {}): Promise<ActorRuntime> =>
  new CoreRuntime(await start(), options.context);

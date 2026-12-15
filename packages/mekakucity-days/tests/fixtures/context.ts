import { Actor, action, actor, state, type ActorContextProvider, type ActorDescriptor, type ActorRef, type ActorTransactionHooks } from "@mekakucity/actors";
import { AsyncLocalStorage } from "node:async_hooks";

// One module for both sides: the test sets the caller, the isolates build `this.ctx` from what was carried.
export const caller = new AsyncLocalStorage<string>();

interface Ctx {
  readonly caller: string | undefined;
  readonly origin: ActorDescriptor | undefined;
  readonly hooks: ActorTransactionHooks;
}

export const provider: ActorContextProvider<string> = {
  carry: () => caller.getStore(),
  build: (carried, hooks, _self, origin) => ({ caller: carried, origin, hooks }) satisfies Ctx,
};

// Hook runs of this isolate; kept outside state so rollbacks do not erase them.
const log: string[] = [];

@actor("days/test/Who")
export class Who extends Actor<Who, {}> {
  @state accessor seen: (string | null)[] = [];
  @state accessor value = 0;

  get #ctx(): Ctx {
    return this.ctx as unknown as Ctx;
  }

  @action async whoami(): Promise<string | undefined> {
    return this.#ctx.caller;
  }

  @action async ask(other: ActorRef<Who>): Promise<string | undefined> {
    return other.whoami();
  }

  /** Detached: records who it ran for and where its chain started. */
  @action async note(): Promise<void> {
    this.seen = [...this.seen, `${this.#ctx.caller ?? "-"}@${this.#ctx.origin?.id ?? "-"}`];
  }

  @action async notes(): Promise<(string | null)[]> {
    return this.seen;
  }

  @action async sendNote(target: ActorRef<Who>): Promise<void> {
    target.note.runDetached();
  }

  @action async bump(): Promise<void> {
    const { hooks } = this.#ctx;
    hooks.afterCommit((info) => { log.push(`outer committed v${info.version} ${info.changed.join(",")}`); });
    this.value += 1;
    try {
      await this.failInside();
    } catch {
      log.push("caught");
    }
    await this.succeedInside();
  }

  @action async failInside(): Promise<void> {
    const { hooks } = this.#ctx;
    hooks.afterCommit(() => { log.push("failed inner committed"); });
    hooks.onRollback(() => { log.push("failed inner rolled back"); });
    this.value += 100;
    throw new Error("inner failure");
  }

  @action async succeedInside(): Promise<void> {
    this.#ctx.hooks.afterCommit(() => { log.push("inner committed"); });
  }

  @action async bumpThenFail(): Promise<void> {
    this.#ctx.hooks.onRollback(() => { log.push("rolled back"); });
    this.#ctx.hooks.afterCommit(() => { log.push("must not run"); });
    this.value += 1;
    throw new Error("outer failure");
  }

  @action async log(): Promise<string[]> {
    return [...log];
  }

  @action async read(): Promise<number> {
    return this.value;
  }
}

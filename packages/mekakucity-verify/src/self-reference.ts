import { Actor, actor, ActorSelfRefUnavailableError, action, state } from "@mekakucity/actors";
import type { ActorRef } from "@mekakucity/actors";
import type { ActorRuntime } from "@mekakucity/actors/runtime";
import { describe, expect } from "vitest";
import { completesBeforeTimeout, deferred, turn } from "./helpers.js";
import { createRuntimeTestTools, type ActorRuntimeConformanceHooks } from "./runtime.js";

export const selfReferenceSuite = (factory: () => ActorRuntime, hooks?: ActorRuntimeConformanceHooks): void => {
  const { it } = createRuntimeTestTools(factory, hooks);
  describe("@mekakucity/actors self references", () => {
  it("runs a detached self-message after the sending action commits", async (runtime) => {
    const processed = deferred();
    @actor("verify/self-reference/SelfMessagingActor")
    class SelfMessagingActor extends Actor<SelfMessagingActor, {}> {
      @state accessor count = 0;
      get doubled() { return this.count * 2; }
      @action async send() { this.count = 1; this.asRef.increment.runDetached(1); }
      @action async increment(by: number) { this.count += by; processed.resolve(); }
      @action async typecheckOnly() {
        this.asRef.increment.runDetached(1);
        // @ts-expect-error self references expose detached calls only.
        this.asRef.increment(1);
        // @ts-expect-error self references do not expose actor state.
        this.asRef.count;
        // @ts-expect-error self references do not expose actor getters.
        this.asRef.doubled;
        // @ts-expect-error self references cannot be passed as actor references.
        const ref: ActorRef<SelfMessagingActor> = this.asRef;
        void ref;
      }
    }

    const subject = await runtime.run(async () => {
      const ref = await Actor.ofNamed(SelfMessagingActor, "detached-self-message").orSpawn(() => ({}));
      await ref.send();
      return ref;
    });
    await processed.promise;
    await runtime.run(async () => {
      await Actor.refreshValues(subject);
      expect(subject.count).toBe(2);
    });
  });

  it("runs detached messages concurrently across different targets", async (runtime) => {
    const release = deferred();
    const completed = deferred();
    @actor("verify/self-reference/WaitingActor")
    class WaitingActor extends Actor<WaitingActor, {}> {
      @action async wait() {
        await release.promise;
        completed.resolve();
      }
    }
    @actor("verify/self-reference/ReleasingActor")
    class ReleasingActor extends Actor<ReleasingActor, {}> {
      @action async release() { release.resolve(); }
    }
    @actor("verify/self-reference/ConcurrentSender")
    class ConcurrentSender extends Actor<ConcurrentSender, {
      waiting: ActorRef<WaitingActor>;
      releasing: ActorRef<ReleasingActor>;
    }> {
      @state accessor waiting = this.input.waiting;
      @state accessor releasing = this.input.releasing;
      @action async send() {
        this.waiting.wait.runDetached();
        this.releasing.release.runDetached();
      }
    }

    await runtime.run(async () => {
      const waiting = await Actor.ofNamed(WaitingActor, "concurrent-waiting").orSpawn(() => ({}));
      const releasing = await Actor.ofNamed(ReleasingActor, "concurrent-releasing").orSpawn(() => ({}));
      const sender = await Actor.ofNamed(ConcurrentSender, "concurrent-sender")
        .orSpawn(() => ({ waiting, releasing }));
      await sender.send();
    });
    await completesBeforeTimeout(completed.promise);
  });

  it("discards a detached self-message when the sending action rolls back", async (runtime) => {
    const processed = deferred();
    @actor("verify/self-reference/RollingBackActor")
    class RollingBackActor extends Actor<RollingBackActor, {}> {
      @state accessor count = 0;
      @action async sendThenFail() { this.asRef.increment.runDetached(); throw new Error("rollback"); }
      @action async send() { this.asRef.increment.runDetached(); }
      @action async increment() { this.count += 1; processed.resolve(); }
    }

    const subject = await runtime.run(async () => {
      const ref = await Actor.ofNamed(RollingBackActor, "rolled-back-self-message").orSpawn(() => ({}));
      await expect(ref.sendThenFail()).rejects.toThrow("rollback");
      return ref;
    });
    await turn();
    await runtime.run(async () => {
      await Actor.refreshValues(subject);
      expect(subject.count).toBe(0);
    });

    await runtime.run(() => subject.send());
    await processed.promise;
    await runtime.run(async () => {
      await Actor.refreshValues(subject);
      expect(subject.count).toBe(1);
    });
  });

  it("keeps Actor.asRef off actor references and rejects it during construction", async (runtime) => {
    @actor("verify/self-reference/ConstructorActor")
    class ConstructorActor extends Actor<ConstructorActor, {}> {
      @state accessor errorName = (() => {
        try {
          void this.asRef;
          return null;
        } catch (error) {
          return error instanceof Error ? error.name : null;
        }
      })();
    }

    await runtime.run(async () => {
      const subject = await Actor.spawn(ConstructorActor, {});
      expect("asRef" in subject).toBe(false);
      expect(subject.errorName).toBe(ActorSelfRefUnavailableError.name);
    });
  });
  });
};

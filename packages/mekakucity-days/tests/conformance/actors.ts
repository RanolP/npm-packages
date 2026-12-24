import "@mekakucity/actors/polyfill";
import { type Timer, Actor, ActorRuntime, action, actor, state, ActorReentrancyError, type ActorCommitInfo, type ActorRef, type Cloneable } from "@mekakucity/actors";

// Actor classes for the conformance tests; the days host runs each one in its own isolate.

@actor("conf/Peer")
export class Peer extends Actor<Peer, {}> {
  @action async ping() { return "pong"; }
}

@actor("conf/Failing")
export class Failing extends Actor<Failing, {}> {
  @action async fail() { throw new Error("action failure"); }
}

@actor("conf/Counter")
export class Counter extends Actor<Counter, { peer?: ActorRef<Peer>; other?: ActorRef<Counter> }> {
  @state accessor other = this.input.other ?? null as ActorRef<Counter> | null;
  @state accessor value = 0;
  @state accessor peer = this.input.peer ?? null as ActorRef<Peer> | null;
  @action async read() { return this.value; }
  @action async set(value: number) { this.value = value; }
  @action async commitAcrossActor() { this.value = 1; await this.peer!.ping(); }
  @action async commitThenFail() { this.value = 1; await this.peer!.ping(); throw new Error("fail after commit"); }
  @action async setOtherThenFail(target: ActorRef<Counter>) { await target.set(7); throw new Error("caller failed after callee committed"); }
  @action async setOtherStateThenFail() { await this.other!.set(7); throw new Error("caller failed after callee committed"); }
  @action async inner() { this.value = 5; await this.peer!.ping(); }
  @action async run() { await this.inner(); throw new Error("abort after commit point"); }
}

@actor("conf/Serializable")
export class Serializable extends Actor<Serializable, {}> {
  @state accessor value = "safe";
  @action async breakState() { this.value = (() => "not cloneable") as unknown as string; }
  @action async read() { return this.value; }
}

@actor("conf/Mailbox")
export class Mailbox extends Actor<Mailbox, {}> {
  @state accessor events: string[] = [];
  @action async work(label: string, delay: number) {
    this.events = [...this.events, `start:${label}`];
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    this.events = [...this.events, `end:${label}`];
  }
  @action async read() { return this.events; }
}

@actor("conf/Nested")
export class Nested extends Actor<Nested, {}> {
  @state accessor count = 0;
  @action async childFailure() { this.count += 10; throw new Error("child"); }
  @action async parent() {
    this.count += 1;
    try { await this.childFailure(); } catch { /* parent continues */ }
    this.count += 1;
  }
  @action async parentViaRef(self: ActorRef<Nested>) {
    this.count += 1;
    try { await self.childFailure(); } catch { /* parent continues */ }
    this.count += 1;
  }
  @action async fail() { this.count = 99; throw new Error("parent"); }
  @action async read() { return this.count; }
}

@actor("conf/Named")
export class Named extends Actor<Named, { count: number }> {
  @state accessor count = this.input.count;
  @action async read() { return this.count; }
}

@actor("conf/Ring")
export class Ring extends Actor<Ring, { peer?: ActorRef<Ring> }> {
  @state accessor peer = this.input.peer ?? null as ActorRef<Ring> | null;
  @action async callPeer(): Promise<string> { return this.peer?.callPeer() ?? "done"; }
  @action async setPeer(peer: ActorRef<Ring>) { this.peer = peer; }
  @action async leaf() { return "leaf"; }
  @action async callLeaf(): Promise<string> { return this.peer!.leaf(); }
  @action async callPeerCaught(): Promise<string> {
    try { await this.peer!.callPeer(); return "no error"; } catch (error) { return error instanceof ActorReentrancyError ? "reentrancy" : String(error); }
  }
}

@actor("conf/GetterCounter")
export class GetterCounter extends Actor<GetterCounter, {}> {
  @state accessor count = 1;
  get doubled() { return this.count * 2; }
  get label() { return `count:${this.doubled}`; }
  @action async increment() { this.count += 1; }
}

@actor("conf/Queue")
export class Queue<T extends Cloneable> extends Actor<Queue<T>, { items: T[] }> {
  @state accessor items: T[] = this.input.items;
  @action async push(item: T) { this.items = [...this.items, item]; }
  @action async pop(): Promise<T | undefined> {
    const [item, ...remaining] = this.items;
    this.items = remaining;
    return item;
  }
  @action async list(): Promise<T[]> { return this.items; }
}

@actor("conf/Echo")
export class Echo extends Actor<Echo, {}> {
  @action async echo<T extends Cloneable>(value: T): Promise<T> { return value; }
}

@actor("conf/TodoList")
export class TodoList extends Actor<TodoList, {}> {
  @state accessor #items: string[] = [];
  @state accessor count = 10;
  @state accessor #count = 0;
  @action async add(item: string) { this.#items = [...this.#items, item]; }
  @action async addInPlace(item: string) { this.#items.push(item); }
  @action async addThenFail(item: string) { this.#items = [...this.#items, item]; throw new Error("discard this item"); }
  @action async items() { return this.#items; }
  @action async incrementPrivate() { this.#count += 1; return this.#count; }
  @action async publicCount() { return this.count; }
}

@actor("conf/NimGame")
export class NimGame extends Actor<NimGame, { players: string[] }> {
  @state accessor players: string[] = this.input.players;
  @state accessor turn: 0 | 1 = 0;
  @state accessor stonesLeft = 11;
  @state accessor started = false;
  get currentPlayer() { return this.players[this.turn] ?? null; }
  get isOver() { return this.started && this.stonesLeft === 0; }
  @action async enter(player: string) {
    if (this.started) throw new Error("game already started");
    if (this.players.length >= 2) throw new Error("game full");
    this.players = [...this.players, player];
  }
  @action async take(player: string, stones: number) {
    if (this.players.length < 2) throw new Error("need two players");
    if (player !== this.currentPlayer) throw new Error("not your turn");
    if (!Number.isInteger(stones) || stones < 1 || stones > 3 || stones > this.stonesLeft) throw new Error("invalid take");
    this.started = true;
    this.stonesLeft -= stones;
    this.turn = this.turn === 0 ? 1 : 0;
    return this.stonesLeft;
  }
}

@actor("conf/Observed")
export class Observed extends Actor<Observed, { target?: ActorRef<Observed> }> {
  @state accessor target = this.input.target ?? null as ActorRef<Observed> | null;
  @state accessor count = 0;
  @state accessor flag = false;
  @action async noop() {}
  @action async increment() { this.count += 1; }
  @action async reads(target: ActorRef<Observed>) { await target.noop(); }
  @action async readsStateTarget() { await this.target!.noop(); }
  // Commit events are recorded inside the actor, where its commits happen.
  @action async commitEventsAcrossCall(): Promise<ActorCommitInfo[]> {
    const target = this.target!;
    const runtime = ActorRuntime.current("observe commits");
    const self = runtime.selfDescriptorOf(this);
    const events: ActorCommitInfo[] = [];
    const stop = runtime.onCommit((info) => {
      if (info.actor.type === self.type && info.actor.id === self.id) events.push(info);
    });
    this.flag = true;
    await target.noop();
    stop();
    return events;
  }
}

@actor("conf/RefHolder")
export class RefHolder extends Actor<RefHolder, { boundary: ActorRef<Peer>; child: ActorRef<Peer> }> {
  @state accessor boundary = this.input.boundary;
  @state accessor child = this.input.child as ActorRef<Peer> | null;
  @action async dropThenFail() { this.child = null; await this.boundary.ping(); throw new Error("rollback after drop"); }
  @action async pingChild() { return this.child ? await this.child.ping() : "none"; }
  @action async childId() { return this.child?.id ?? null; }
}

@actor("conf/Keeper")
export class Keeper extends Actor<Keeper, {}> {
  @state accessor child = null as ActorRef<Peer> | null;
  @action async make() { this.child = await Actor.spawn(Peer, {}); }
  @action async take(): Promise<ActorRef<Peer> | null> { const child = this.child; this.child = null; return child; }
  @action async makeAnonymous(): Promise<ActorRef<Peer>> { return Actor.spawn(Peer, {}); }
}

@actor("conf/ResultActor")
export class ResultActor extends Actor<ResultActor, {}> {
  @state accessor value = 0;
  @action async badFunction() { this.value = 1; return (() => 1) as unknown as number; }
  @action async badClass() { return new (class Local { x = 1; })() as unknown as number; }
  @action async badSymbolKey() { return { [Symbol("k")]: 1 } as unknown as number; }
  @action async plainObject() { return { a: 1, nested: { b: [1, 2] } }; }
  @action async makeChild(): Promise<ActorRef<Peer>> { return Actor.spawn(Peer, {}); }
  @action async read() { return this.value; }
}

@actor("conf/Ledger")
export class Ledger extends Actor<Ledger, {}> {
  @state accessor total = 0;
  @state accessor runs = 0;
  @state accessor limit = Infinity;
  @action async add(amount: number): Promise<number> {
    this.runs += 1;
    this.total += amount;
    if (this.total > this.limit) throw new Error("over the limit");
    return this.total;
  }
  @action async subtract(amount: number): Promise<number> {
    this.runs += 1;
    this.total -= amount;
    return this.total;
  }
  @action async setLimit(limit: number) { this.limit = limit; }
  @action async read() { return { total: this.total, runs: this.runs }; }
  @action async addThrough(self: ActorRef<Ledger>, amount: number): Promise<number> {
    return self.add.runIdempotently({ key: "self" }, amount);
  }
}

@actor("conf/Forwarder")
export class Forwarder extends Actor<Forwarder, {}> {
  @action async forward(ledger: ActorRef<Ledger>, key: string, amount: number): Promise<number> {
    return ledger.add.runIdempotently({ key }, amount);
  }
}

@actor("conf/SelfSender")
export class SelfSender extends Actor<SelfSender, {}> {
  @state accessor count = 0;
  @state accessor order: string[] = [];
  @state accessor errorName = (() => {
    try { void this.asRef; return null; } catch (error) { return error instanceof Error ? error.name : null; }
  })() as string | null;
  @action async send() { this.count = 1; this.asRef.increment.runDetached(1); }
  @action async sendThenFail() { this.asRef.increment.runDetached(1); throw new Error("rollback"); }
  @state accessor ring: Timer<SelfSender> | null = null;
  @action async ringPast() { this.ring = this.asRef.increment.schedule({ at: new Date(0) }, 1); }
  /** Records "early" now, and "late" from a timer `ms` later. */
  @action async ringLate(ms = 150) {
    this.ring = this.asRef.record.schedule({ after: { ms } }, "late");
    this.asRef.record.runDetached("early");
  }
  @action async sendBoth() {
    this.asRef.record.runDetached("early");
    this.asRef.record.runDetached("late");
  }
  @action async ringFlaky() { this.ring = this.asRef.flaky.schedule({ after: { ms: 0 } }); }
  @action async flaky() {
    if (this.ring!.attempt === 0) throw new Error("first run fails");
    this.order = [...this.order, `attempt ${this.ring!.attempt}`];
  }
  @action async ringFatal() { this.ring = this.asRef.fatal.schedule({ after: { ms: 0 } }); }
  @action async fatal() {
    this.count += 1;
    throw Object.assign(new Error("cannot succeed"), { name: "NonRetryableError" });
  }
  @action async forget() { this.asRef.increment.schedule({ after: { ms: 0 } }, 1); }
  @action async makeTimer(options: unknown) {
    try {
      (this.asRef.increment.schedule as (options: unknown) => unknown)(options);
    } catch (error) {
      return error instanceof Error ? error.name : null;
    }
    return null;
  }
  @action async increment(by: number) { this.count += by; }
  @action async record(value: string) { this.order = [...this.order, value]; }
  @action async read() { return { count: this.count, order: this.order, errorName: this.errorName, ring: this.ring }; }
}

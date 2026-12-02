/**
 * Keyed advisory locks for one Stateful Actor.
 *
 * Under katsudou every invocation runs in a fresh heap, so a promise chain in a module global or on the
 * class instance cannot order two invocations. `globalThis.Katsudou.lock(key)` can: it grants FIFO per
 * (actor, key), `release()` is idempotent, and locks release when the invocation ends. celld and workerd
 * keep one heap per actor, where the in-memory chain below is equivalent.
 */
interface KatsudouLockApi {
  lock(key: string): Promise<{ release(): void }>;
}

const katsudou = (): KatsudouLockApi | undefined =>
  (globalThis as { Katsudou?: KatsudouLockApi }).Katsudou;

/** True when invocations may not share a heap, so in-memory state is only a cache. Checked per call. */
export const isShared = (): boolean => katsudou() !== undefined;

/** Per-host keyed lock: katsudou's when present, otherwise a FIFO promise chain per key. */
export class LockSpace {
  readonly #chains = new Map<string, Promise<void>>();

  async with<T>(key: string, work: () => Promise<T>): Promise<T> {
    const api = katsudou();
    if (api) {
      const held = await api.lock(key);
      try {
        return await work();
      } finally {
        held.release();
      }
    }
    const previous = this.#chains.get(key) ?? Promise.resolve();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const tail = previous.then(() => gate, () => gate);
    this.#chains.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      open();
      if (this.#chains.get(key) === tail) this.#chains.delete(key);
    }
  }

  /** Runs under the lock only when heaps are not shared; in-memory guards already order work there. */
  whenShared<T>(key: string, work: () => Promise<T>): Promise<T> {
    return isShared() ? this.with(key, work) : work();
  }
}

// The worker's half of the pool protocol: its lines to the pool, and what it asks the pool.
import { decode } from "../../codec.js";
import type { AnswerLine, PoolAsk } from "../../pool-protocol.js";

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

let write: ((line: string) => void) | undefined;
const pending = new Map<number, Pending>();
let next = 0;

/** Sends the worker's lines with `send` from now on. */
export const connect = (send: (line: string) => void): void => {
  write = send;
};

/** Asks the pool for what an isolate cannot do itself; rejects with the pool's error and its `code`. */
export const ask = (question: PoolAsk): Promise<unknown> =>
  new Promise((resolve, reject) => {
    if (!write) throw new Error("The days pool worker is not connected to its pool");
    const q = next++;
    pending.set(q, { resolve, reject });
    write(JSON.stringify({ q, ask: question }));
  });

/** Settles what the worker asked with the pool's answer. */
export const answered = (line: AnswerLine): void => {
  const waiting = pending.get(line.a);
  if (!waiting) return;
  pending.delete(line.a);
  if (line.ok) waiting.resolve(decode(line.value));
  else waiting.reject(Object.assign(new Error(line.error.message), line.error.code ? { code: line.error.code } : {}));
};

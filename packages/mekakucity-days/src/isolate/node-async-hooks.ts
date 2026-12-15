// `node:async_hooks` inside an actor isolate: the AsyncLocalStorage that @mekakucity/actors needs, on deno_core's
// async context variables.
interface AsyncVariable<Value> {
  enter(value: Value): unknown;
  get(): Value | undefined;
}

declare const Deno: {
  readonly core: {
    readonly AsyncVariable: new <Value>() => AsyncVariable<Value>;
    setAsyncContext(context: unknown): void;
  };
};

export class AsyncLocalStorage<Value> {
  readonly #variable = new Deno.core.AsyncVariable<Value | undefined>();

  run<Result, Args extends unknown[]>(store: Value, callback: (...args: Args) => Result, ...args: Args): Result {
    const previous = this.#variable.enter(store);
    try {
      return callback(...args);
    } finally {
      Deno.core.setAsyncContext(previous);
    }
  }

  exit<Result, Args extends unknown[]>(callback: (...args: Args) => Result, ...args: Args): Result {
    const previous = this.#variable.enter(undefined);
    try {
      return callback(...args);
    } finally {
      Deno.core.setAsyncContext(previous);
    }
  }

  getStore(): Value | undefined {
    return this.#variable.get();
  }
}

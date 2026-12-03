// katsudou-owned node:timers: Timeout/Immediate objects over the journaled timers (journaled, replayable).
// Replaces the vendored ext:deno_node/timers.ts, which sits on deno_core's wall-clock timer wheel.
(function () {
  const { core } = __bootstrap;
  const base = Deno.__kTimers;
  const { AbortError, ERR_INVALID_ARG_TYPE } = core.loadExtScript("ext:deno_node/internal/errors.ts");
  const kEmptyObject = Object.freeze({ __proto__: null });

  const check = (callback) => {
    if (typeof callback !== "function") throw new ERR_INVALID_ARG_TYPE("callback", "Function", callback);
  };

  class Timeout {
    constructor(callback, delay, args, repeat) {
      this._callback = callback;
      this._delay = delay;
      this._args = args;
      this._repeat = repeat;
      this._destroyed = false;
      this._refed = true;
      this._arm();
    }
    _arm() {
      const set = this._repeat ? base.setInterval : base.setTimeout;
      this._id = set(() => {
        if (!this._repeat) this._destroyed = true;
        this._callback.apply(this, this._args);
      }, this._delay);
    }
    ref() { this._refed = true; return this; }
    unref() { this._refed = false; return this; }
    hasRef() { return this._refed; }
    refresh() {
      if (!this._destroyed) base.clearTimeout(this._id);
      this._destroyed = false;
      this._arm();
      return this;
    }
    close() { clearTimeout(this); return this; }
    [Symbol.toPrimitive]() { return this._id; }
  }

  function setTimeout(callback, delay, ...args) {
    check(callback);
    return new Timeout(callback, delay, args, false);
  }
  function setInterval(callback, delay, ...args) {
    check(callback);
    return new Timeout(callback, delay, args, true);
  }
  function clearTimeout(timer) {
    if (timer instanceof Timeout) {
      if (timer._destroyed) return;
      timer._destroyed = true;
      base.clearTimeout(timer._id);
    } else if (timer != null) {
      base.clearTimeout(Number(timer));
    }
  }

  // Immediates run in one batch, after the microtask queue drains and in insertion order.
  let queue = [];
  let scheduled = false;
  class Immediate {
    constructor(callback, args) {
      this._onImmediate = callback;
      this._args = args;
      this._destroyed = false;
      this._refed = true;
    }
    ref() { this._refed = true; return this; }
    unref() { this._refed = false; return this; }
    hasRef() { return this._refed; }
  }
  function flush() {
    scheduled = false;
    const batch = queue;
    queue = [];
    for (const immediate of batch) {
      if (immediate._destroyed) continue;
      immediate._destroyed = true;
      immediate._onImmediate.apply(immediate, immediate._args);
    }
  }
  function setImmediate(callback, ...args) {
    check(callback);
    const immediate = new Immediate(callback, args);
    queue.push(immediate);
    if (!scheduled) {
      scheduled = true;
      base.setTimeout(flush, 0);
    }
    return immediate;
  }
  function clearImmediate(immediate) {
    if (immediate instanceof Immediate) immediate._destroyed = true;
  }

  const withSignal = (signal, start) => {
    if (signal?.aborted) return Promise.reject(new AbortError(undefined, { cause: signal.reason }));
    return new Promise((resolve, reject) => {
      const handle = start(resolve);
      if (signal) {
        signal.addEventListener("abort", () => {
          handle.cancel();
          reject(new AbortError(undefined, { cause: signal.reason }));
        }, { once: true });
      }
    });
  };
  function setTimeoutPromise(delay, value, options = kEmptyObject) {
    return withSignal(options.signal, (resolve) => {
      const timer = new Timeout(() => resolve(value), delay, [], false);
      return { cancel: () => clearTimeout(timer) };
    });
  }
  function setImmediatePromise(value, options = kEmptyObject) {
    return withSignal(options.signal, (resolve) => {
      const immediate = setImmediate(() => resolve(value));
      return { cancel: () => clearImmediate(immediate) };
    });
  }
  async function* setIntervalAsync(delay, value, options = kEmptyObject) {
    const { signal } = options;
    let pending = 0;
    let wake;
    const timer = new Timeout(() => { pending++; wake?.(); }, delay, [], true);
    try {
      while (true) {
        if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
        if (pending === 0) await new Promise((resolve) => { wake = resolve; signal?.addEventListener("abort", resolve, { once: true }); });
        if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
        for (; pending > 0; pending--) yield value;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const scheduler = {
    wait: (delay, options) => setTimeoutPromise(delay, undefined, options),
    yield: () => setImmediatePromise(),
  };
  const promises = { setTimeout: setTimeoutPromise, setImmediate: setImmediatePromise, setInterval: setIntervalAsync, scheduler };

  return {
    setTimeout, clearTimeout, setInterval, clearInterval: clearTimeout, setImmediate, clearImmediate, promises,
  };
})();

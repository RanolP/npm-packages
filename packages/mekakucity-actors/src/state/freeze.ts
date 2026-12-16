const readOnly = (message: string) => () => {
  throw new TypeError(message);
};

/**
 * Freezes `value` and everything it reaches. A Map or Set gets mutators that throw `message`. ArrayBuffer views
 * cannot be frozen and are left writable. Objects in `done` are skipped with what they reach.
 */
const freezeDeep = <T>(value: T, message: string, done: WeakSet<object>): T => {
  if (!value || typeof value !== "object" || done.has(value)) return value;
  done.add(value);
  if (ArrayBuffer.isView(value)) return value;
  if (value instanceof Map) {
    for (const [key, item] of value) {
      freezeDeep(key, message, done);
      freezeDeep(item, message, done);
    }
    const throws = readOnly(message);
    Object.defineProperties(value, { set: { value: throws }, delete: { value: throws }, clear: { value: throws } });
  } else if (value instanceof Set) {
    for (const item of value) freezeDeep(item, message, done);
    const throws = readOnly(message);
    Object.defineProperties(value, { add: { value: throws }, delete: { value: throws }, clear: { value: throws } });
  } else {
    for (const key of Object.keys(value)) freezeDeep((value as Record<string, unknown>)[key], message, done);
  }
  return Object.freeze(value);
};

export const deepFreeze = <T>(value: T, visited = new WeakSet<object>()): T =>
  freezeDeep(value, "Actor snapshots are read-only", visited);

// Values frozen as state, with everything they reach, so a new value that reuses parts of the old one only
// freezes what is new.
const frozenState = new WeakSet<object>();

/** Freezes a value assigned to `@state`: state changes by assignment only. */
export const freezeState = <T>(value: T): T =>
  freezeDeep(value, "Actor state changes by assignment only; assign a new value to the @state field", frozenState);

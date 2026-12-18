import { ActorRuntimeError } from "../runtime/errors.js";

/** What `ref.<action>.runIdempotently(options, ...args)` takes. */
export interface ActorIdempotencyOptions {
  /** Names the call among the calls to the same action of the same actor. */
  readonly key: string;
  /** How long after its run the action answers this key without running again. Defaults to 10 minutes. */
  readonly windowMs?: number;
}

/** {@link ActorIdempotencyOptions} with its window resolved, as runtimes receive it. */
export interface ActorIdempotency {
  readonly key: string;
  readonly windowMs: number;
}

export const DEFAULT_IDEMPOTENCY_WINDOW_MS = 600_000;

export const resolveIdempotency = (options: ActorIdempotencyOptions): ActorIdempotency => {
  const { key, windowMs = DEFAULT_IDEMPOTENCY_WINDOW_MS } = options;
  if (typeof key !== "string" || key === "") throw new ActorRuntimeError("runIdempotently() needs a non-empty string key");
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new ActorRuntimeError("runIdempotently() needs a positive finite windowMs");
  return { key, windowMs };
};

/**
 * A text that is the same for equal structured-clone values, so a runtime can tell whether a repeated key came with
 * the same arguments. Object keys are sorted: the order a caller built an object in does not make it another call.
 */
const canonical = (value: unknown): string => {
  const seen = new Map<object, number>();
  const visit = (current: unknown): string => {
    switch (typeof current) {
      case "string":
        return JSON.stringify(current);
      case "number":
        return Object.is(current, -0) ? "-0" : String(current);
      case "bigint":
        return `${current}n`;
      case "boolean":
        return String(current);
      case "undefined":
        return "undefined";
      case "function":
      case "symbol":
        throw new ActorRuntimeError("runIdempotently() arguments must be structuredClone-serializable");
    }
    if (current === null) return "null";
    const object = current as object;
    const known = seen.get(object);
    if (known !== undefined) return `#${known}`;
    seen.set(object, seen.size);
    if (Array.isArray(object)) return `[${object.map(visit).join(",")}]`;
    if (object instanceof Date) return `Date(${object.getTime()})`;
    if (object instanceof RegExp) return `RegExp(${JSON.stringify(object.source)},${object.flags})`;
    if (object instanceof Map) return `Map(${[...object].map(([key, item]) => `${visit(key)}=>${visit(item)}`).join(",")})`;
    if (object instanceof Set) return `Set(${[...object].map(visit).join(",")})`;
    if (object instanceof ArrayBuffer || ArrayBuffer.isView(object)) {
      const bytes = object instanceof ArrayBuffer ? new Uint8Array(object) : new Uint8Array(object.buffer, object.byteOffset, object.byteLength);
      return `${object.constructor.name}(${Array.from(bytes).join(",")})`;
    }
    if (object instanceof Error) return `${object.name}(${JSON.stringify(object.message)})`;
    const record = object as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${visit(record[key])}`).join(",")}}`;
  };
  return visit(value);
};

/** The SHA-256 of the arguments' canonical text, in hex: what a runtime stores to compare a repeated key's arguments. */
export const idempotencyFingerprint = async (args: readonly unknown[]): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(args)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * The value format between the test process and the days host: JSON in which every value that JSON cannot
 * carry, and every object, is a tagged node. Node and the isolates share this module, so neither side depends
 * on the other's V8 serializer version. It covers the structured clone types; callers run structuredClone
 * first where the actor contract requires its errors.
 */
export type Encoded =
  | string
  | boolean
  | null
  | number
  | { readonly t: string; readonly i?: number; readonly v?: unknown; readonly k?: string };

const typedArrays = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array,
} as const;
type TypedArrayName = keyof typeof typedArrays;

const typedArrayName = (value: ArrayBufferView): TypedArrayName | "DataView" => {
  if (value instanceof DataView) return "DataView";
  for (const name of Object.keys(typedArrays) as TypedArrayName[]) {
    if (value instanceof typedArrays[name]) return name;
  }
  throw new TypeError("Unsupported ArrayBuffer view");
};

export const encode = (value: unknown): Encoded => {
  const seen = new Map<object, number>();
  const visit = (current: unknown): Encoded => {
    switch (typeof current) {
      case "string":
      case "boolean":
        return current;
      case "number":
        if (Object.is(current, -0)) return { t: "n", k: "-0" };
        return Number.isFinite(current) ? current : { t: "n", k: String(current) };
      case "bigint":
        return { t: "b", k: current.toString() };
      case "undefined":
        return { t: "u" };
      case "function":
      case "symbol":
        throw new TypeError(`A ${typeof current} cannot be sent to or from the days host`);
    }
    if (current === null) return null;
    const object = current as object;
    const known = seen.get(object);
    if (known !== undefined) return { t: "r", i: known };
    const i = seen.size;
    seen.set(object, i);
    if (Array.isArray(object)) return { t: "a", i, v: Array.from(object, visit) };
    if (object instanceof Date) return { t: "d", i, v: object.getTime() };
    if (object instanceof RegExp) return { t: "x", i, v: [object.source, object.flags] };
    if (object instanceof Map) return { t: "m", i, v: [...object].map(([key, item]) => [visit(key), visit(item)]) };
    if (object instanceof Set) return { t: "s", i, v: [...object].map(visit) };
    if (object instanceof ArrayBuffer) return { t: "ab", i, v: Array.from(new Uint8Array(object)) };
    if (ArrayBuffer.isView(object)) {
      const bytes = new Uint8Array(object.buffer, object.byteOffset, object.byteLength);
      return { t: "ta", i, k: typedArrayName(object), v: Array.from(bytes) };
    }
    if (object instanceof Error) {
      const fields: Record<string, Encoded> = {};
      for (const key of Object.keys(object)) fields[key] = visit((object as unknown as Record<string, unknown>)[key]);
      const error: Record<string, unknown> = { name: object.name, message: object.message, stack: object.stack ?? null, fields };
      if ("cause" in object) error.cause = visit(object.cause);
      return { t: "e", i, v: error };
    }
    const entries: Record<string, Encoded> = {};
    for (const key of Object.keys(object)) entries[key] = visit((object as Record<string, unknown>)[key]);
    return { t: "o", i, v: entries };
  };
  return visit(value);
};

/** Error classes to rebuild by name, so `instanceof` holds after a value crosses the host boundary. */
export type ErrorClasses = Readonly<Record<string, Function>>;

/** Picks the error classes out of a module namespace, such as `@mekakucity/actors`. */
export const errorClassesOf = (namespace: Readonly<Record<string, unknown>>): ErrorClasses =>
  Object.fromEntries(Object.entries(namespace).filter((entry): entry is [string, Function] =>
    typeof entry[1] === "function" && entry[1].prototype instanceof Error));

const globalErrors: ErrorClasses = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };

export const decode = (encoded: Encoded, errorClasses: ErrorClasses = {}): unknown => {
  const objects = new Map<number, unknown>();
  const keep = <T>(i: number | undefined, value: T): T => {
    if (i !== undefined) objects.set(i, value);
    return value;
  };
  const visit = (node: Encoded): unknown => {
    if (node === null || typeof node !== "object") return node;
    const { t, i, v, k } = node;
    switch (t) {
      case "u":
        return undefined;
      case "n":
        return k === "-0" ? -0 : Number(k);
      case "b":
        return BigInt(k!);
      case "r":
        return objects.get(i!);
      case "a": {
        const array = keep(i, [] as unknown[]);
        for (const item of v as Encoded[]) array.push(visit(item));
        return array;
      }
      case "d":
        return keep(i, new Date(v as number));
      case "x": {
        const [source, flags] = v as [string, string];
        return keep(i, new RegExp(source, flags));
      }
      case "m": {
        const map = keep(i, new Map<unknown, unknown>());
        for (const [key, item] of v as [Encoded, Encoded][]) map.set(visit(key), visit(item));
        return map;
      }
      case "s": {
        const set = keep(i, new Set<unknown>());
        for (const item of v as Encoded[]) set.add(visit(item));
        return set;
      }
      case "ab":
        return keep(i, Uint8Array.from(v as number[]).buffer);
      case "ta": {
        const buffer = Uint8Array.from(v as number[]).buffer;
        const name = k as TypedArrayName | "DataView";
        return keep(i, name === "DataView" ? new DataView(buffer) : new typedArrays[name](buffer));
      }
      case "e": {
        const { name, message, stack, fields, cause } = v as {
          name: string; message: string; stack: string | null; fields: Record<string, Encoded>; cause?: Encoded;
        };
        const Class = (Object.hasOwn(errorClasses, name) ? errorClasses[name] : undefined)
          ?? (Object.hasOwn(globalErrors, name) ? globalErrors[name] : Error);
        // Built without its constructor, whose parameters differ per class; the fields below restore its state.
        const error = keep(i, Object.create(Class.prototype) as Error);
        Object.defineProperty(error, "message", { value: message, writable: true, configurable: true });
        if (stack !== null) Object.defineProperty(error, "stack", { value: stack, writable: true, configurable: true });
        if (error.name !== name) Object.defineProperty(error, "name", { value: name, writable: true, configurable: true });
        for (const [key, item] of Object.entries(fields)) (error as unknown as Record<string, unknown>)[key] = visit(item);
        if (cause !== undefined) Object.defineProperty(error, "cause", { value: visit(cause), writable: true, configurable: true });
        return error;
      }
      case "o": {
        const object = keep(i, {} as Record<string, unknown>);
        for (const [key, item] of Object.entries(v as Record<string, Encoded>)) object[key] = visit(item);
        return object;
      }
    }
    throw new TypeError(`Unknown days value tag ${t}`);
  };
  return visit(encoded);
};

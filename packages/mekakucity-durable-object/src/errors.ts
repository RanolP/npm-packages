import {
  ActorContextUnavailableError,
  ActorIdempotencyKeyError,
  ActorKilledError,
  ActorReentrancyError,
  ActorResultSerializationError,
  ActorRuntimeError,
  ActorSnapshotUnavailableError,
  ActorStateSerializationError,
  ActorTransactionHookError,
  NoActiveActorRuntimeError,
  NoActiveTransactionError,
} from "@mekakucity/actors";
import type { Outcome, WireError } from "./protocol.js";

const knownErrors: Record<string, Function> = {
  ActorContextUnavailableError,
  ActorIdempotencyKeyError,
  ActorKilledError,
  ActorReentrancyError,
  ActorResultSerializationError,
  ActorRuntimeError,
  ActorSnapshotUnavailableError,
  ActorStateSerializationError,
  ActorTransactionHookError,
  NoActiveActorRuntimeError,
  NoActiveTransactionError,
};

interface Registration {
  readonly ErrorClass: Function;
  readonly fields: readonly string[] | undefined;
}

// A Map keeps lookups to registered names: a wire name like "__proto__" or "toString" never reaches Object.prototype.
const registry = new Map<string, Registration>();
for (const [name, ErrorClass] of Object.entries(knownErrors)) registry.set(name, { ErrorClass, fields: undefined });

/** Registers an error class by name so a thrown error of that name is rebuilt with its prototype and fields
 *  when it crosses an isolate boundary. Call it in every isolate that may throw or receive the error.
 *
 *  `fields` is an allowlist of what travels. Without it every enumerable own field travels, so pass it for any
 *  class that holds log-only data. An entry is a top-level key ("code") or, for an array of objects, a key with the
 *  one member to keep ("notes[].note"), which drops the sibling members of each element. */
export const registerWireError = (name: string, ErrorClass: Function, fields?: readonly string[]): void => {
  registry.set(name, { ErrorClass, fields });
};

const EXCLUDED_FIELDS = new Set(["__proto__", "constructor", "name", "message", "stack"]);

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

/** Applies one allowlist projection ("notes[].note") to an already cloned array. */
const project = (value: unknown, member: string): unknown => {
  if (!Array.isArray(value)) return undefined;
  const out: unknown[] = [];
  for (const element of value) {
    if (element === null || typeof element !== "object" || !hasOwn(element, member) || EXCLUDED_FIELDS.has(member)) {
      return undefined;
    }
    const picked: Record<string, unknown> = {};
    Object.defineProperty(picked, member, {
      value: (element as Record<string, unknown>)[member],
      writable: true,
      enumerable: true,
      configurable: true,
    });
    out.push(picked);
  }
  return out;
};

const wireFieldsOf = (error: unknown, allow: readonly string[] | undefined): Record<string, unknown> | undefined => {
  if (!(error instanceof Error)) return undefined;
  const fields: Record<string, unknown> = {};
  let any = false;
  const keys: [key: string, member: string | undefined][] = allow
    ? allow.map((entry) => {
        const at = entry.indexOf("[].");
        return at < 0 ? ([entry, undefined] as [string, undefined]) : [entry.slice(0, at), entry.slice(at + 3)];
      })
    : Object.keys(error).map((key) => [key, undefined]);
  for (const [key, member] of keys) {
    if (EXCLUDED_FIELDS.has(key) || !hasOwn(error, key)) continue;
    let value: unknown;
    try {
      // The read and the clone share one guard: a throwing getter or an unclonable value skips the field, and the
      // cloned copy (not the live reference) is what travels.
      value = structuredClone((error as unknown as Record<string, unknown>)[key]);
      if (member !== undefined) {
        value = project(value, member);
        if (value === undefined) continue;
      }
    } catch {
      continue;
    }
    Object.defineProperty(fields, key, { value, writable: true, enumerable: true, configurable: true });
    any = true;
  }
  return any ? fields : undefined;
};

// When caller and host share an isolate (always under vitest-plugin), the
// caller gets the original error object back; elsewhere it gets a rebuilt one.
const vault = new Map<string, unknown>();
const VAULT_LIMIT = 256;

export const toWireError = (error: unknown): WireError => {
  const token = crypto.randomUUID();
  vault.set(token, error);
  if (vault.size > VAULT_LIMIT) vault.delete(vault.keys().next().value!);
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  const fields = wireFieldsOf(error, registry.get(name)?.fields);
  return fields ? { name, message, token, fields } : { name, message, token };
};

export const fromWireError = (wire: WireError): unknown => {
  if (vault.has(wire.token)) {
    const original = vault.get(wire.token);
    vault.delete(wire.token);
    return original;
  }
  const error = new Error(wire.message);
  const registration = registry.get(wire.name);
  if (registration) Object.setPrototypeOf(error, registration.ErrorClass.prototype);
  error.name = wire.name;
  if (wire.fields) {
    // defineProperty, not assignment: a setter or a "__proto__" key on the wire must not run code or swap the prototype.
    const allow = registration?.fields && new Set(registration.fields.map((entry) => entry.split("[].")[0]));
    for (const key of Object.keys(wire.fields)) {
      if (EXCLUDED_FIELDS.has(key) || (allow && !allow.has(key))) continue;
      Object.defineProperty(error, key, {
        value: wire.fields[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return error;
};

export const capture = async <T>(work: () => Promise<T>): Promise<Outcome<T>> => {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: toWireError(error) };
  }
};

export const unwrap = <T>(outcome: Outcome<T>): T => {
  if (outcome.ok) return outcome.value;
  throw fromWireError(outcome.error);
};

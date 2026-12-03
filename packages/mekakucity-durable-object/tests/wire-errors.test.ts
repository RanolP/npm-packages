import { describe, expect, test } from "vitest";
import { fromWireError, registerWireError, toWireError } from "../src/errors.js";

class FakeDomainError extends Error {
  code = "invalid_item";
  status = 400;
  notes: string[] = ["a", "b"];
  publicMessage() {
    return `public:${this.code}`;
  }
}

describe("wire errors across isolates", () => {
  // Regression: an error thrown in one isolate and rebuilt in another (token not in the vault) lost its class and
  // fields, so `instanceof DomainError` failed and the server answered 500 instead of 400 invalid_item.
  test("a registered class keeps instanceof, fields and methods when the vault misses", () => {
    registerWireError("FakeDomainError", FakeDomainError);
    const original = new FakeDomainError("bad item");
    original.name = "FakeDomainError";
    const wire = toWireError(original);
    // Simulates the receiving isolate: a fresh wire object whose token the vault has never seen.
    const crossed = structuredClone({ ...wire, token: "not-in-vault" });
    const rebuilt = fromWireError(crossed) as FakeDomainError;
    expect(rebuilt).not.toBe(original);
    expect(rebuilt).toBeInstanceOf(FakeDomainError);
    expect(rebuilt.message).toBe("bad item");
    expect(rebuilt.code).toBe("invalid_item");
    expect(rebuilt.status).toBe(400);
    expect(rebuilt.notes).toEqual(["a", "b"]);
    expect(rebuilt.publicMessage()).toBe("public:invalid_item");
  });

  test("a vault hit returns the original object and unclonable fields are dropped", () => {
    const error = Object.assign(new Error("x"), { fn: () => 1, ok: 1 });
    const wire = toWireError(error);
    expect(wire.fields).toEqual({ ok: 1 });
    expect(fromWireError(wire)).toBe(error);
  });

  // Regression: the raw provider `body` and notes[].fields are log-only; with an allowlist they must not travel.
  test("an allowlist keeps log-only fields off the wire", () => {
    class Allowed extends Error {
      code = "c";
      body = { secret: "provider-body" };
      notes = [{ note: "n1", fields: { token: "x" } }];
    }
    registerWireError("AllowedErr", Allowed, ["code", "notes[].note"]);
    const error = new Allowed("m");
    error.name = "AllowedErr";
    const wire = toWireError(error);
    expect(wire.fields).toEqual({ code: "c", notes: [{ note: "n1" }] });
    const rebuilt = fromWireError(structuredClone({ ...wire, token: "nope" })) as Allowed;
    expect(rebuilt).toBeInstanceOf(Allowed);
    expect(rebuilt.notes).toEqual([{ note: "n1" }]);
    expect("body" in rebuilt).toBe(false);
  });

  // Regression: a throwing enumerable getter made toWireError throw and lose the original error; the clone
  // result was discarded so the live reference travelled.
  test("a throwing getter is skipped and the cloned value travels", () => {
    const live = { n: 1 };
    const error = new Error("g");
    Object.defineProperty(error, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });
    Object.defineProperty(error, "live", { enumerable: true, value: live });
    const wire = toWireError(error);
    expect(wire.fields).toEqual({ live: { n: 1 } });
    expect(wire.fields!.live).not.toBe(live);
    expect(fromWireError(wire)).toBe(error);
  });

  // Regression: Object.assign ran setters and a "__proto__" own key swapped the prototype of the rebuilt error.
  test("hostile wire fields cannot run setters or swap the prototype", () => {
    class Guarded extends Error {
      set trap(_v: unknown) {
        throw new Error("setter ran");
      }
    }
    registerWireError("GuardedErr", Guarded);
    const fields = JSON.parse('{"__proto__":{"polluted":true},"trap":1,"constructor":"x","message":"evil","ok":2}');
    const rebuilt = fromWireError({ name: "GuardedErr", message: "m", token: "nope", fields }) as Guarded;
    expect(Object.getPrototypeOf(rebuilt)).toBe(Guarded.prototype);
    expect((rebuilt as unknown as { polluted?: boolean }).polluted).toBeUndefined();
    expect(rebuilt.message).toBe("m");
    expect(Object.getOwnPropertyDescriptor(rebuilt, "trap")?.value).toBe(1);
    expect((rebuilt as unknown as { ok: number }).ok).toBe(2);
    // Registry lookup stays on own keys: "toString" is not a registered class.
    const plain = fromWireError({ name: "toString", message: "m", token: "nope" }) as Error;
    expect(Object.getPrototypeOf(plain)).toBe(Error.prototype);
  });
});

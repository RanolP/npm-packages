import * as Actors from "@mekakucity/actors";
import { ActorKilledError } from "@mekakucity/actors";
import { expect, test } from "vitest";
import { decode, encode, errorClassesOf } from "../src/codec.js";

// Through JSON text, as on the wire.
const roundTrip = (value: unknown) => decode(JSON.parse(JSON.stringify(encode(value))), errorClassesOf(Actors));

test("keeps the values JSON loses", () => {
  const key = { k: 1 };
  const bytes = new Uint8Array([9, 1, 2, 3, 9]);
  const value = roundTrip({
    values: [undefined, Number.NaN, -0, Infinity, 2n ** 70n, new Date(5), /a+/gi],
    map: new Map([[key, new Set([1, "1"])]]),
    view: bytes.subarray(1, 4),
  }) as { values: unknown[]; map: Map<{ k: number }, Set<unknown>>; view: Uint8Array };
  expect(value.values).toEqual([undefined, Number.NaN, -0, Infinity, 2n ** 70n, new Date(5), /a+/gi]);
  expect(Object.is(value.values[2], -0)).toBe(true);
  expect([...value.map]).toEqual([[{ k: 1 }, new Set([1, "1"])]]);
  expect(value.view).toEqual(new Uint8Array([1, 2, 3]));
});

test("keeps shared and cyclic references", () => {
  const shared = { n: 1 };
  const cycle: Record<string, unknown> = { pair: [shared, shared] };
  cycle.self = cycle;
  const value = roundTrip(cycle) as { self: unknown; pair: [object, object] };
  expect(value.self).toBe(value);
  expect(value.pair[0]).toBe(value.pair[1]);
});

test("rebuilds known error classes with their fields", () => {
  const error = roundTrip(new ActorKilledError("actor_7")) as ActorKilledError;
  expect(error).toBeInstanceOf(ActorKilledError);
  expect(error.message).toBe(new ActorKilledError("actor_7").message);
  const other = roundTrip(Object.assign(new Error("x", { cause: 3 }), { name: "AppError", code: "E1" })) as Error;
  expect([other.constructor, other.name, other.message, other.cause, (other as Error & { code: string }).code])
    .toEqual([Error, "AppError", "x", 3, "E1"]);
});

test("rejects functions", () => {
  expect(() => encode({ f() {} })).toThrow(TypeError);
});

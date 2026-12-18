import { expect, test, vi } from "vitest";
// @ts-expect-error: a fixture without types
import { increment } from "./external/counter.cjs";
import { greet } from "./greeting.js";
import { subject } from "./subject.js";

// Without a factory, vitest looks for __mocks__ files before it mocks the module's exports.
vi.mock("./subject.js");
vi.mock("./external/counter.cjs", () => ({ increment: vi.fn(() => 42) }));

test("vi.mock without a factory mocks every export", () => {
  expect(vi.isMockFunction(subject)).toBe(true);
  vi.mocked(subject).mockReturnValue("automocked");
  expect(greet()).toBe("hello, automocked");
});

test("vi.mock replaces a module outside vitest's module graph", () => {
  expect(increment()).toBe(42);
});

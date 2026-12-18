import { expect, test, vi } from "vitest";
import { greet } from "./greeting.js";
import { subject } from "./subject.js";

vi.mock("./subject.js", () => ({ subject: vi.fn(() => "mocked") }));

test("vi.mock replaces a module that the code under test imports", () => {
  expect(greet()).toBe("hello, mocked");
  expect(subject).toHaveBeenCalledOnce();
});

test("vi.mocked changes the mock per test", () => {
  vi.mocked(subject).mockReturnValueOnce("again");
  expect(greet()).toBe("hello, again");
});

test("vi.importActual reaches the module behind the mock", async () => {
  const actual = await vi.importActual<typeof import("./subject.js")>("./subject.js");
  expect(actual.subject()).toBe("days");
});

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/pool", import.meta.url));
const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");

interface Report {
  testResults: { name: string; assertionResults: { title: string; status: string; failureMessages: string[] }[] }[];
  snapshot: { added: number; unmatched: number; updated: number };
}

/** Runs the fixture project's tests with the days pool in its own vitest, and answers its JSON report. */
const runFixture = async (): Promise<Report> => {
  const directory = await mkdtemp(join(tmpdir(), "days-pool-test-"));
  try {
    const output = join(directory, "report.json");
    // The outer vitest's variables would tell the inner one it runs inside a worker.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    const child = spawn(process.execPath, [vitest, "run", "--root", fixture, "--reporter=json", `--outputFile=${output}`], {
      env: { ...env, CI: "true" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    const report = await readFile(output, "utf8").catch(() => {
      throw new Error(`The fixture run wrote no report:\n${stderr}`);
    });
    return JSON.parse(report) as Report;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("runs test files and their actors in days app isolates with vitest's mocks, timers, snapshots, files and external modules", async () => {
  const report = await runFixture();
  const results = Object.fromEntries(
    report.testResults.flatMap((file) =>
      file.assertionResults.map((result) => [`${file.name.slice(fixture.length + 1)} > ${result.title}`, result.status]),
    ),
  );
  expect(results).toEqual({
    "actors.test.ts > runs actors in the test file's isolate, each test on the beforeAll state": "passed",
    "actors.test.ts > starts the next test from the beforeAll state again": "passed",
    "actors.test.ts > vi.mock reaches a module that an actor imports": "passed",
    "actors.test.ts > vi.stubGlobal reaches an actor's fetch": "passed",
    "actors.test.ts > fake timers run an actor's timer": "passed",
    "actors.test.ts > an actor's result crosses the codec as a copy": "passed",
    "actors.test.ts > a detached delivery runs its action once, with the test's module state": "passed",
    "automock.test.ts > vi.mock without a factory mocks every export": "passed",
    "automock.test.ts > vi.mock replaces a module outside vitest's module graph": "passed",
    "conditions.test.ts > resolves package exports with the conditions that execArgv adds": "passed",
    "external.test.ts > runs CommonJS and ES modules that vitest leaves outside its module graph": "passed",
    "external.test.ts > fails a require of a missing built-in only when the module runs it": "passed",
    "external.test.ts > runs a file that two external modules import once": "passed",
    "external.test.ts > gives an external module that imports vitest the instance running the test": "passed",
    "external.test.ts > gives a default import in an ES module package that file's default export": "passed",
    "failing.test.ts > reports a failed assertion": "failed",
    "fetch.test.ts > vi.stubGlobal replaces the fetch of the code under test": "passed",
    "files.test.ts > imports a file with ?raw": "passed",
    "files.test.ts > reads a file with node:fs/promises": "passed",
    "files.test.ts > names the alternatives to a synchronous read": "passed",
    "isolate.test.ts > runs in a days app isolate": "passed",
    "isolate.test.ts > has only the Node built-ins of a days isolate": "passed",
    "isolate.test.ts > has the process.env vitest gives its workers": "passed",
    "isolate.test.ts > imports the package root, whose bundler loads only when it runs": "passed",
    "mock.test.ts > vi.mock replaces a module that the code under test imports": "passed",
    "node-compat.test.ts > stream pipes object and byte streams through transforms, with backpressure and errors": "passed",
    "node-compat.test.ts > string_decoder holds a character split across chunks": "passed",
    "node-compat.test.ts > events, async_hooks, timers and util behave as in Node": "passed",
    "node-compat.test.ts > path, url, querystring and os answer as Node does on POSIX": "passed",
    "node-compat.test.ts > assert checks values and errors as Node does": "passed",
    "mock.test.ts > vi.mocked changes the mock per test": "passed",
    "mock.test.ts > vi.importActual reaches the module behind the mock": "passed",
    "snapshot.test.ts > matches a snapshot file": "passed",
    "snapshot.test.ts > matches an inline snapshot": "passed",
    "sqlite.test.ts > node:sqlite runs statements with Node's parameters and results": "passed",
    "sqlite.test.ts > node:sqlite keeps Node's defaults: foreign keys on, no double-quoted strings, no unsafe integers": "passed",
    "sqlite.test.ts > node:sqlite copies a database with serialize and deserialize": "passed",
    "timers.test.ts > fake timers drive setTimeout and Date in the code under test": "passed",
  });
  const failure = report.testResults.find((file) => file.name.endsWith("failing.test.ts"))!.assertionResults[0]!;
  expect(failure.failureMessages.join("\n")).toContain("expected 2 to be 3");
  expect(report.snapshot).toMatchObject({ added: 0, unmatched: 0, updated: 0 });
}, 120_000);

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { daysBinary } from "../src/binary.js";

type Reply =
  | { id: number; t: "response"; status: number; headers: [string, string][]; body: string }
  | { id: number; t: "deployed" }
  | { id: number; t: "removed"; existed: boolean }
  | { id: number; t: "error"; message: string };

const fixture = fileURLToPath(new URL("./fixtures/app", import.meta.url));

/** A `days --apps` process. `send` writes one message and resolves with the reply that carries its id. */
const apps = () => {
  const child = spawn(daysBinary(), ["--apps"], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map<number, (reply: Reply) => void>();
  const order: number[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply: Reply = JSON.parse(line);
    order.push(reply.id);
    waiting.get(reply.id)?.(reply);
  });
  let next = 0;
  const send = (message: Record<string, unknown>) => {
    const id = next++;
    const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ ...message, id })}\n`);
    return reply;
  };
  return {
    order,
    deploy: (app: string, env: Record<string, string>, dir = fixture) => send({ t: "deploy", app, dir, env }),
    request: (app: string, path: string, { method = "GET", body }: { method?: string; body?: string } = {}) =>
      send({
        t: "request",
        app,
        method,
        url: `http://app.local${path}`,
        headers: [],
        body: body === undefined ? null : Buffer.from(body).toString("base64"),
      }),
    remove: (app: string) => send({ t: "remove", app }),
    async [Symbol.asyncDispose]() {
      child.stdin.end();
      expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
    },
  };
};

const text = (reply: Reply) => (reply.t === "response" ? Buffer.from(reply.body, "base64").toString() : reply);

test("an app isolate runs a Worker bundle's fetch handler with its bindings and Node built-ins", async () => {
  await using days = apps();
  // Sent before the app loads, so they wait for it.
  const [deployed, hello, digest, asset, missing, thrown] = await Promise.all([
    days.deploy("a", { NAME: "days" }),
    days.request("a", "/hello?id=x"),
    days.request("a", "/digest", { method: "POST", body: "días ✓" }),
    days.request("a", "/hello.txt"),
    days.request("a", "/missing.txt"),
    days.request("a", "/throw"),
  ]);
  expect(deployed).toMatchObject({ t: "deployed" });
  expect(text(hello)).toBe("hello, days from x");
  expect(JSON.parse(text(digest) as string)).toEqual({
    sha256: "eaf5cc4ce8315dd50dbf26f5237a8996934f11fb3288ef2d3bf1bb0a5444d236",
    base64url: "ZMOtYXMg4pyT",
  });
  expect(text(asset)).toBe("static file\n");
  expect(missing).toMatchObject({ t: "response", status: 404 });
  expect(thrown).toMatchObject({ t: "error", message: expect.stringContaining("handler failed") });
});

test("requests run concurrently and each keeps its own async context", async () => {
  await using days = apps();
  await days.deploy("a", {});
  const slow = days.request("a", "/slow?id=first&ms=100");
  const fast = days.request("a", "/slow?id=second&ms=0");
  const replies = await Promise.all([slow, fast]);
  expect(replies.map((reply) => JSON.parse(text(reply) as string).id)).toEqual(["first", "second"]);
  expect(days.order.slice(-2)).toEqual([replies[1].id, replies[0].id]);
});

test("one process serves several apps, each in its own isolate", async () => {
  await using days = apps();
  await Promise.all([days.deploy("a", { NAME: "alpha" }), days.deploy("b", { NAME: "beta" })]);
  // A slow request in one app does not hold up the other.
  let slowDone = false;
  const slow = days.request("a", "/slow?ms=200").then(() => (slowDone = true));
  expect(text(await days.request("b", "/hello?id=1"))).toBe("hello, beta from 1");
  expect(slowDone).toBe(false);
  await slow;
  expect(text(await days.request("a", "/hello?id=2"))).toBe("hello, alpha from 2");
  expect(await days.request("c", "/hello")).toMatchObject({ t: "error", message: "No app c is deployed" });
});

test("a redeploy replaces the app once it loads, and a failed one keeps the old version", async () => {
  await using days = apps();
  await days.deploy("a", { NAME: "one" });
  const inFlight = days.request("a", "/slow?id=old&ms=100");
  expect(await days.deploy("a", { NAME: "two" })).toMatchObject({ t: "deployed" });
  expect(JSON.parse(text(await inFlight) as string)).toEqual({ id: "old" });
  expect(text(await days.request("a", "/hello?id=x"))).toBe("hello, two from x");

  expect(await days.deploy("a", { NAME: "three" }, "/nonexistent")).toMatchObject({ t: "error" });
  expect(text(await days.request("a", "/hello?id=x"))).toBe("hello, two from x");

  expect(await days.remove("a")).toMatchObject({ t: "removed", existed: true });
  expect(await days.request("a", "/hello")).toMatchObject({ t: "error" });
});

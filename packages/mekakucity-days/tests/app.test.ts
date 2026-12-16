import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { daysBinary } from "../src/binary.js";

type Line =
  | { id: number; t: "response"; status: number; headers: [string, string][] }
  | { id: number; t: "chunk"; body: string }
  | { id: number; t: "end" }
  | { id: number; t: "deployed" }
  | { id: number; t: "removed"; existed: boolean }
  | { id: number; t: "error"; message: string };

/** A message's last line; for a request that ends, its head with the whole body. */
type Reply =
  | { id: number; t: "response"; status: number; headers: [string, string][]; body: string }
  | Exclude<Line, { t: "response" | "chunk" | "end" }>;

const fixture = fileURLToPath(new URL("./fixtures/app", import.meta.url));

/** A `days --apps` process. Each message gets the lines that carry its id. */
const apps = () => {
  const child = spawn(daysBinary(), ["--apps"], { stdio: ["pipe", "pipe", "inherit"] });
  const listeners = new Map<number, (line: Line) => void>();
  // Ids of the messages answered, in the order their last line arrived.
  const order: number[] = [];
  createInterface({ input: child.stdout }).on("line", (text) => {
    const line: Line = JSON.parse(text);
    if (line.t !== "response" && line.t !== "chunk") order.push(line.id);
    listeners.get(line.id)?.(line);
  });
  let next = 0;
  const write = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const open = (message: Record<string, unknown>) => {
    const id = next++;
    const lines: Line[] = [];
    const waiters = new Set<() => void>();
    listeners.set(id, (line) => {
      lines.push(line);
      for (const wake of waiters) wake();
      waiters.clear();
    });
    write({ ...message, id });
    const until = async <T>(found: () => T | undefined): Promise<T> => {
      for (;;) {
        const value = found();
        if (value !== undefined) return value;
        await new Promise<void>((wake) => waiters.add(wake));
      }
    };
    const received = () =>
      Buffer.concat(lines.flatMap((line) => (line.t === "chunk" ? [Buffer.from(line.body, "base64")] : [])));
    const done = until((): Reply | undefined => {
      const last = lines.at(-1);
      if (last === undefined || last.t === "response" || last.t === "chunk") return undefined;
      if (last.t !== "end") return last;
      const head = lines[0] as Extract<Line, { t: "response" }>;
      return { ...head, body: received().toString("base64") };
    });
    return {
      id,
      done,
      /** Resolves once the body received so far contains `text`. */
      receives: (text: string) => until(() => (received().toString().includes(text) ? true : undefined)),
      abort: () => write({ t: "abort", app: message.app, id }),
    };
  };
  const stream = (app: string, path: string, { method = "GET", body }: { method?: string; body?: string } = {}) =>
    open({
      t: "request",
      app,
      method,
      url: `http://app.local${path}`,
      headers: [],
      body: body === undefined ? null : Buffer.from(body).toString("base64"),
    });
  return {
    order,
    deploy: (app: string, env: Record<string, string>, dir = fixture) => open({ t: "deploy", app, dir, env }).done,
    request: (...args: Parameters<typeof stream>) => stream(...args).done,
    stream,
    remove: (app: string) => open({ t: "remove", app }).done,
    /** Stops or resumes reading days's stdout, as a slow controller would. */
    pause: () => child.stdout.pause(),
    resume: () => child.stdout.resume(),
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

test("an app's fetch goes out through the host", async () => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.url === "/moved") return response.writeHead(302, { location: "/target" }).end();
      response.writeHead(201, { "x-echo": `${request.method} ${request.headers["x-from"]}` }).end(`got ${body}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await using days = apps();
    await days.deploy("a", {});
    const through = (to: string) => days.request("a", `/fetch?to=${encodeURIComponent(to)}`).then((reply) => JSON.parse(text(reply) as string));
    expect(await through(`${origin}/target`)).toEqual({ status: 201, url: `${origin}/target`, echo: "POST app", body: "got ping" });
    // A 302 answering a POST turns into a GET, as in browsers.
    expect(await through(`${origin}/moved`)).toEqual({ status: 201, url: `${origin}/target`, echo: "GET app", body: "got " });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect((await through(`${origin}/target`)).error).toMatch(/^TypeError: .*connect/i);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

/** A local upstream server for the app's fetch. `closed` lists the paths whose connection dropped before the
 * response finished. */
const upstream = async (handle: (path: string, response: import("node:http").ServerResponse) => void) => {
  const closed: string[] = [];
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    seen.push(path);
    response.on("close", () => {
      if (!response.writableFinished) closed.push(path);
    });
    handle(path, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    closed,
    seen,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
};

test("an upstream response streams through the app to the controller as it arrives", async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  using server = await upstream(async (_path, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: one\n\n");
    await released;
    response.end("data: two\n\n");
  });
  await using days = apps();
  await days.deploy("a", {});
  const call = days.stream("a", `/proxy?to=${encodeURIComponent(`${server.origin}/events`)}`);
  // The upstream has not finished, so this part can only have arrived as a stream.
  await call.receives("data: one");
  release();
  const reply = await call.done;
  expect(text(reply)).toBe("data: one\n\ndata: two\n\n");
  expect(reply).toMatchObject({ status: 200, headers: expect.arrayContaining([["content-type", "text/event-stream"]]) });
});

test("aborting a request cancels the app's upstream fetch, before and after its headers", async () => {
  using server = await upstream((path, response) => {
    if (path === "/body") {
      response.writeHead(200);
      response.write("start");
    }
    // Otherwise it never answers.
  });
  await using days = apps();
  await days.deploy("a", {});
  const proxy = (path: string) => days.stream("a", `/proxy?to=${encodeURIComponent(`${server.origin}${path}`)}`);

  const streaming = proxy("/body");
  await streaming.receives("start");
  streaming.abort();
  expect(await streaming.done).toEqual({ id: streaming.id, t: "error", message: "The request was aborted" });
  await vi.waitFor(() => expect(server.closed).toContain("/body"));

  const waiting = proxy("/head");
  await vi.waitFor(() => expect(server.seen).toContain("/head"));
  waiting.abort();
  expect(await waiting.done).toEqual({ id: waiting.id, t: "error", message: "The request was aborted" });
  await vi.waitFor(() => expect(server.closed).toContain("/head"));

  // The app keeps serving.
  expect(text(await days.request("a", "/hello?id=x"))).toBe("hello, undefined from x");
});

test("a controller that stops reading stops the app from reading its upstream", async () => {
  let sent = 0;
  const piece = Buffer.alloc(64 * 1024, "x");
  using server = await upstream((_path, response) => {
    response.writeHead(200);
    // Writes for as long as the reader takes it.
    const pump = () => {
      while (response.write(piece)) sent += piece.length;
      sent += piece.length;
      response.once("drain", pump);
    };
    pump();
  });
  await using days = apps();
  await days.deploy("a", {});
  const call = days.stream("a", `/proxy?to=${encodeURIComponent(`${server.origin}/endless`)}`);
  await call.receives("xxxx");
  days.pause();
  // The upstream stops once the buffers between it and the controller fill up. Without backpressure days keeps
  // reading it into memory, and it never stops.
  const stall = async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const before = sent;
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (sent === before) return sent;
    }
    throw new Error(`the upstream never stopped; it sent ${sent} bytes`);
  };
  const stalled = await stall();
  expect(stalled).toBeLessThan(64 * 1024 * 1024);
  days.resume();
  await vi.waitFor(() => expect(sent).toBeGreaterThan(stalled + 4 * 1024 * 1024), { timeout: 5000 });
  call.abort();
  expect(await call.done).toMatchObject({ t: "error", message: "The request was aborted" });
}, 20000);

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { type ClientRequest, type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from "node:http";
import { connect as http2Connect } from "node:http2";
import { type AddressInfo, connect as netConnect, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { build } from "esbuild";
import { daysBinary } from "../src/binary.js";
import { bundleActors } from "../src/bundle.js";

const fixture = fileURLToPath(new URL("./fixtures/app", import.meta.url));

type Answer = { status: number; headers: IncomingMessage["headers"]; body: string };

const read = (response: IncomingMessage) =>
  new Promise<Answer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => chunks.push(chunk));
    response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    response.on("error", reject);
  });

/** Where days listens: its app port on loopback, or its admin socket. */
type Target = { host: string; port: number } | { socketPath: string };

/** An HTTP/1.1 request to `target`. `answered` resolves at the response head. */
const open = (target: Target, method: string, path: string, body?: string) => {
  let request!: ClientRequest;
  const answered = new Promise<IncomingMessage>((resolve, reject) => {
    request = httpRequest({ ...target, method, path }, resolve);
    request.on("error", reject);
  });
  if (body !== undefined) request.end(body);
  return { request, answered };
};

const call = async (target: Target, method: string, path: string, body?: string) => {
  const { request, answered } = open(target, method, path, body);
  if (body === undefined) request.end();
  return read(await answered);
};

/** A loopback port no one listens on now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = netServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

/**
 * A `days --apps` process with its app port on loopback and its admin socket in a fresh directory, and `options`
 * such as `deployments` in its config.
 */
const apps = async (options: { deployments?: string; drainTimeoutMs?: number; telemetry?: string } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "days-apps-"));
  const listen = { host: "127.0.0.1", port: await freePort() };
  const admin = { socketPath: join(dir, "admin.sock") };
  const config = join(dir, "days.json");
  await writeFile(config, JSON.stringify({ listen: `${listen.host}:${listen.port}`, admin: admin.socketPath, ...options }));
  const child = spawn(daysBinary(), ["--apps", config], { stdio: ["ignore", "inherit", "inherit"] });
  const closed = new Promise((resolve) => child.on("close", resolve));
  // days binds the app port before the admin socket.
  await vi.waitFor(() => expect(existsSync(admin.socketPath)).toBe(true), { timeout: 10000 });
  return {
    listen,
    admin,
    deploy: (app: string, env: Record<string, string>, appDir = fixture, state?: string, limits?: object, actors?: object) =>
      call(admin, "PUT", `/apps/${app}`, JSON.stringify({ dir: appDir, env, state, limits, actors })),
    remove: (app: string) => call(admin, "DELETE", `/apps/${app}`),
    request: (app: string, path: string, { method = "GET", body }: { method?: string; body?: string } = {}) =>
      call(listen, method, `/apps/${app}${path}`, body),
    /** A request whose body the test writes and whose response it reads as it streams. */
    open: (app: string, path: string, method = "GET") => open(listen, method, `/apps/${app}${path}`),
    terminate: () => child.kill("SIGTERM"),
    closed,
    async [Symbol.asyncDispose]() {
      child.kill("SIGTERM");
      expect(await closed).toBe(0);
      await rm(dir, { recursive: true, force: true });
    },
  };
};

/** Resolves once the text received on `response` contains `text`. */
const receives = (response: IncomingMessage, text: string) =>
  new Promise<void>((resolve) => {
    let received = "";
    const listen = (chunk: Buffer) => {
      received += chunk.toString();
      if (received.includes(text)) {
        response.off("data", listen);
        resolve();
      }
    };
    response.on("data", listen);
  });

/** A local upstream server for the app's fetch. `closed` lists the paths whose connection dropped before the
 * response finished. */
const upstream = async (handle: (path: string, response: ServerResponse) => void) => {
  const closed: string[] = [];
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    seen.push(path);
    response.on("close", () => {
      if (!response.writableFinished) closed.push(path);
    });
    request.resume();
    request.on("end", () => handle(path, response));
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

test("an app isolate runs a Worker bundle's fetch handler with its bindings and Node built-ins", async () => {
  await using days = await apps();
  expect(await days.deploy("a", { NAME: "days" })).toMatchObject({ status: 200, body: '{"deployed":true}' });
  expect(JSON.parse((await call(days.admin, "GET", "/apps")).body)).toEqual({ apps: ["a"] });
  expect(await days.request("a", "/hello?id=x")).toMatchObject({ status: 200, body: "hello, days from x" });
  expect(JSON.parse((await days.request("a", "/digest", { method: "POST", body: "días ✓" })).body)).toEqual({
    sha256: "eaf5cc4ce8315dd50dbf26f5237a8996934f11fb3288ef2d3bf1bb0a5444d236",
    base64url: "ZMOtYXMg4pyT",
  });
  expect(await days.request("a", "/hello.txt")).toMatchObject({ status: 200, body: "static file\n" });
  expect(await days.request("a", "/missing.txt")).toMatchObject({ status: 404 });
  expect(await days.request("a", "/throw")).toMatchObject({ status: 500 });
});

test("one h2c connection carries concurrent requests, each with its own async context", async () => {
  await using days = await apps();
  await days.deploy("a", {});
  const session = http2Connect("http://app.local", { createConnection: () => netConnect(days.listen.port, days.listen.host) });
  try {
    const finished: string[] = [];
    const get = (id: string, ms: number) =>
      new Promise<string>((resolve, reject) => {
        const stream = session.request({ ":path": `/apps/a/slow?id=${id}&ms=${ms}` });
        let body = "";
        stream.on("data", (chunk: Buffer) => (body += chunk));
        stream.on("end", () => {
          finished.push(id);
          resolve(JSON.parse(body).id);
        });
        stream.on("error", reject);
      });
    expect(await Promise.all([get("first", 150), get("second", 0)])).toEqual(["first", "second"]);
    expect(finished).toEqual(["second", "first"]);
  } finally {
    session.close();
  }
});

test("one process serves several apps, each in its own isolate", async () => {
  await using days = await apps();
  await Promise.all([days.deploy("a", { NAME: "alpha" }), days.deploy("b", { NAME: "beta" })]);
  // A slow request in one app does not hold up the other.
  let slowDone = false;
  const slow = days.request("a", "/slow?ms=200").then(() => (slowDone = true));
  expect((await days.request("b", "/hello?id=1")).body).toBe("hello, beta from 1");
  expect(slowDone).toBe(false);
  await slow;
  expect((await days.request("a", "/hello?id=2")).body).toBe("hello, alpha from 2");
  expect(await days.request("c", "/hello")).toMatchObject({ status: 404, body: 'No app "c" is deployed\n' });
});

test("a redeploy replaces the app once it loads, and a failed one keeps the old version", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "one" });
  const inFlight = days.request("a", "/slow?id=old&ms=100");
  expect(await days.deploy("a", { NAME: "two" })).toMatchObject({ status: 200 });
  expect(JSON.parse((await inFlight).body)).toEqual({ id: "old" });
  expect((await days.request("a", "/hello?id=x")).body).toBe("hello, two from x");

  expect(await days.deploy("a", { NAME: "three" }, "/nonexistent")).toMatchObject({ status: 422 });
  expect((await days.request("a", "/hello?id=x")).body).toBe("hello, two from x");

  expect(JSON.parse((await days.remove("a")).body)).toEqual({ existed: true });
  expect(await days.request("a", "/hello")).toMatchObject({ status: 404 });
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
    await using days = await apps();
    await days.deploy("a", {});
    const through = async (to: string) => JSON.parse((await days.request("a", `/fetch?to=${encodeURIComponent(to)}`)).body);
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

test("request and response bodies stream both ways", async () => {
  await using days = await apps();
  await days.deploy("a", {});
  const { request, answered } = days.open("a", "/echo", "POST");
  request.write("first;");
  const response = await answered;
  // The client has not finished its body, so this part can only have come back as a stream.
  await receives(response, "first;");
  const rest = read(response);
  request.end("second");
  expect((await rest).body).toBe("second");
});

test("an upstream response streams through the app as it arrives", async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  using server = await upstream(async (_path, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: one\n\n");
    await released;
    response.end("data: two\n\n");
  });
  await using days = await apps();
  await days.deploy("a", {});
  const { request, answered } = days.open("a", `/proxy?to=${encodeURIComponent(`${server.origin}/events`)}`);
  request.end();
  const response = await answered;
  expect(response.headers["content-type"]).toBe("text/event-stream");
  await receives(response, "data: one");
  const rest = read(response);
  release();
  expect((await rest).body).toBe("data: two\n\n");
});

test("a client that hangs up aborts the app's upstream fetch, before and after its headers", async () => {
  using server = await upstream((path, response) => {
    if (path === "/body") {
      response.writeHead(200);
      response.write("start");
    }
    // Otherwise it never answers.
  });
  await using days = await apps();
  await days.deploy("a", {});
  const proxy = (path: string) => days.open("a", `/proxy?to=${encodeURIComponent(`${server.origin}${path}`)}`);

  const streaming = proxy("/body");
  streaming.request.end();
  await receives(await streaming.answered, "start");
  streaming.request.destroy();
  await vi.waitFor(() => expect(server.closed).toContain("/body"));

  const waiting = proxy("/head");
  waiting.request.end();
  waiting.answered.catch(() => {});
  await vi.waitFor(() => expect(server.seen).toContain("/head"));
  waiting.request.destroy();
  await vi.waitFor(() => expect(server.closed).toContain("/head"));

  // The app keeps serving.
  expect((await days.request("a", "/hello?id=x")).body).toBe("hello, undefined from x");
});

test("a client that stops reading stops the app from reading its upstream", async () => {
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
  await using days = await apps();
  await days.deploy("a", {});
  const { request, answered } = days.open("a", `/proxy?to=${encodeURIComponent(`${server.origin}/endless`)}`);
  request.end();
  const response = await answered;
  await receives(response, "xxxx");
  response.pause();
  // The upstream stops once the buffers between it and the client fill up. Without backpressure days keeps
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
  response.resume();
  await vi.waitFor(() => expect(sent).toBeGreaterThan(stalled + 4 * 1024 * 1024), { timeout: 5000 });
  request.destroy();
}, 20000);

/** The app of fixtures/app-actors.ts, with its actors in `actors.js`, and a state file for it. */
const actorApp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "days-app-actors-"));
  const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  await build({
    entryPoints: [source("./fixtures/app-actors.ts")],
    outfile: join(dir, "index.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: "es2022",
    external: ["node:*", "cloudflare:workers"],
    logLevel: "silent",
  });
  await bundleActors([source("./fixtures/counter.ts"), source("./conformance/actors.ts"), source("./fixtures/effects.ts")], join(dir, "actors.js"));
  return { dir, state: join(dir, "state.db") };
};

const value = async (answer: Promise<Answer>) => {
  const { status, body } = await answer;
  expect(status, body).toBe(200);
  return JSON.parse(body) as unknown;
};

test("an app's actors keep their state across a redeploy and a restart", async () => {
  const app = await actorApp();
  {
    await using days = await apps();
    expect((await days.deploy("a", {}, app.dir, app.state)).status).toBe(200);
    expect(await value(days.request("a", "/add?by=2"))).toBe(2);
    // The new version opens the state file once the old one closed it.
    expect((await days.deploy("a", {}, app.dir, app.state)).status).toBe(200);
    expect(await value(days.request("a", "/add?by=3"))).toBe(5);
  }
  await using days = await apps();
  await days.deploy("a", {}, app.dir, app.state);
  expect(await value(days.request("a", "/add?by=1"))).toBe(6);
}, 20000);

test("a deploy's actors.fetchRetry sets which statuses its actors' runs retry", async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    if (requests === 1) response.writeHead(503, { "retry-after": "0" });
    response.end(JSON.stringify({ request: requests }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const to = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const app = await actorApp();
    await using days = await apps();
    expect(await days.deploy("a", {}, app.dir, app.state, undefined, { fetchRetry: { statuses: [200] } })).toMatchObject({
      status: 400, body: expect.stringContaining("fetchRetry.statuses must be error statuses"),
    });
    expect((await days.deploy("a", {}, app.dir, app.state, undefined, { fetchRetry: { statuses: [503] } })).status).toBe(200);
    await value(days.request("a", `/post?to=${encodeURIComponent(to)}`));
    await vi.waitFor(async () => expect(await value(days.request("a", "/seen"))).toMatchObject([{ answer: { request: 2 } }]));
    expect(requests).toBe(2);
  } finally {
    server.close();
  }
}, 20000);

test("an app's idempotent actor call answers a repeated key, across a restart too", async () => {
  const app = await actorApp();
  {
    await using days = await apps();
    await days.deploy("a", {}, app.dir, app.state);
    expect(await value(days.request("a", "/ledger?key=a&by=2"))).toEqual({ total: 2, runs: 1 });
    expect(await value(days.request("a", "/ledger?key=a&by=2"))).toEqual({ total: 2, runs: 1 });
  }
  await using days = await apps();
  await days.deploy("a", {}, app.dir, app.state);
  expect(await value(days.request("a", "/ledger?key=a&by=2"))).toEqual({ total: 2, runs: 1 });
  expect(await value(days.request("a", "/ledger?key=b&by=2"))).toEqual({ total: 4, runs: 2 });
}, 20000);

test("an app delivers the messages and timers its actors left queued when days stopped", async () => {
  const app = await actorApp();
  {
    await using days = await apps();
    await days.deploy("a", {}, app.dir, app.state);
    // Records "early" from a detached message, and "late" from a timer 150 ms later.
    await value(days.request("a", "/ring"));
  }
  await using days = await apps();
  await days.deploy("a", {}, app.dir, app.state);
  // Nothing calls the actors: the app delivers what is due as soon as it loads.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await value(days.request("a", "/order"))).toEqual(["early", "late"]);
}, 20000);

test("a bundle that uses Durable Objects fails to deploy", async () => {
  await using days = await apps();
  const dir = await mkdtemp(join(tmpdir(), "days-do-app-"));
  await writeFile(join(dir, "index.js"), `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {}
export default { fetch: () => new Response("ok") };
`);
  const answer = await days.deploy("a", {}, dir);
  expect(answer.status).toBe(422);
  expect(answer.body).toContain("DurableObject");
  expect(await days.request("a", "/")).toMatchObject({ status: 404 });
});

test("a deploy with a state file needs the actors bundle", async () => {
  await using days = await apps();
  const answer = await days.deploy("a", {}, fixture, join(await mkdtemp(join(tmpdir(), "days-state-")), "state.db"));
  expect(answer.status).toBe(422);
  expect(answer.body).toContain("actors.js is missing");
});

test("a days started on the deployments file serves what was deployed, as last deployed", async () => {
  const app = await actorApp();
  const deployments = join(await mkdtemp(join(tmpdir(), "days-deployments-")), "deployments.json");
  {
    await using days = await apps({ deployments });
    await days.deploy("a", { NAME: "one" });
    await days.deploy("a", { NAME: "two" });
    await days.deploy("b", { NAME: "beta" });
    await days.remove("b");
    await days.deploy("c", {}, app.dir, app.state);
    expect(await value(days.request("c", "/add?by=2"))).toBe(2);
    // A failed deploy keeps the version before it, in the file too.
    expect((await days.deploy("a", {}, join(app.dir, "missing"))).status).toBe(422);
  }
  // It holds the apps' env, so only its owner reads it.
  expect((await stat(deployments)).mode & 0o777).toBe(0o600);

  await using days = await apps({ deployments });
  // Requests sent before the apps load again wait for them.
  expect((await days.request("a", "/hello?id=x")).body).toBe("hello, two from x");
  expect(await value(days.request("c", "/add?by=1"))).toBe(3);
  expect(await days.request("b", "/hello")).toMatchObject({ status: 404 });
  expect(JSON.parse((await call(days.admin, "GET", "/apps")).body)).toEqual({ apps: ["a", "c"] });
}, 20000);

test("SIGTERM lets requests in flight and running actions finish, then days exits", async () => {
  const app = await actorApp();
  await using days = await apps();
  await days.deploy("a", {});
  await days.deploy("c", {}, app.dir, app.state);
  const slow = days.open("a", "/slow?ms=500&id=late");
  slow.request.end();
  // Its action ends after its request answered; the drain waits for it too.
  const ring = days.request("c", "/ring");
  await new Promise((resolve) => setTimeout(resolve, 100));
  days.terminate();
  await new Promise((resolve) => setTimeout(resolve, 100));
  // New requests are refused: a new connection fails, and a kept-alive one gets 503.
  await days.request("a", "/hello").then(
    (answer) => expect(answer).toMatchObject({ status: 503, body: "days is shutting down\n" }),
    (error: NodeJS.ErrnoException) => expect(error.code).toMatch(/ECONNREFUSED|ENOENT|ECONNRESET/),
  );
  expect(await read(await slow.answered)).toMatchObject({ status: 200, body: JSON.stringify({ id: "late" }) });
  expect((await ring).status).toBe(200);
  expect(await days.closed).toBe(0);

  // The ringing actor's detached message, sent with its commit, survived the stop.
  await using again = await apps();
  await again.deploy("c", {}, app.dir, app.state);
  await vi.waitFor(async () => expect(await value(again.request("c", "/order"))).toEqual(["early", "late"]), { timeout: 5000 });
}, 20000);

test("SIGTERM waits for a response the app already answered to reach a client that reads it slowly", async () => {
  await using days = await apps();
  await days.deploy("a", {});
  const { request, answered } = days.open("a", "/big?mb=8");
  request.end();
  const response = await answered;
  response.pause();
  const body = read(response);
  days.terminate();
  // The app is done with the request, and most of the body still waits in days for the client.
  await new Promise((resolve) => setTimeout(resolve, 300));
  response.resume();
  expect((await body).body.length).toBe(8 << 20);
  expect(await days.closed).toBe(0);
});

test("--drain-timeout bounds how long SIGTERM waits for requests in flight", async () => {
  await using days = await apps({ drainTimeoutMs: 300 });
  await days.deploy("a", {});
  const slow = days.open("a", "/slow?ms=5000");
  slow.request.end();
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Handled before days cuts it off, which can come before days exits.
  const cutOff = expect(slow.answered).rejects.toThrow();
  const stopped = Date.now();
  days.terminate();
  expect(await days.closed).toBe(0);
  expect(Date.now() - stopped).toBeLessThan(2000);
  await cutOff;
});

test("an app isolate that goes over its heap limit is replaced, and the other apps keep serving", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "alpha" }, fixture, undefined, { heapMb: 64 });
  await days.deploy("b", { NAME: "beta" });
  expect((await days.request("a", "/hog")).status).toBe(500);
  // The next request waits for the fresh version.
  expect((await days.request("a", "/hello?id=1")).body).toBe("hello, alpha from 1");
  expect((await days.request("b", "/hello?id=2")).body).toBe("hello, beta from 2");
}, 20000);

test("heapMb holds an isolate's ArrayBuffers too, which live outside its V8 heap", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "alpha" }, fixture, undefined, { heapMb: 64 });
  expect((await days.request("a", "/buffers?mb=40&count=2&keep=1")).status).toBe(500);
  expect((await days.request("a", "/hello?id=1")).body).toBe("hello, alpha from 1");
  // Buffers nothing holds are collected, and their memory is the isolate's to use again.
  expect(JSON.parse((await days.request("a", "/buffers?mb=16&count=50")).body)).toEqual({ allocated: 50 });
  expect(JSON.parse((await days.request("a", "/buffers?mb=40&count=1&keep=1")).body)).toEqual({ allocated: 1 });
}, 20000);

test("an app isolate whose JavaScript runs too long without awaiting is replaced", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "alpha" }, fixture, undefined, { blockMs: 200 });
  const started = Date.now();
  expect((await days.request("a", "/spin?ms=5000")).status).toBe(500);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(await days.request("a", "/spin?ms=10")).toMatchObject({ status: 200, body: "spun" });
  expect((await days.request("a", "/hello?id=1")).body).toBe("hello, alpha from 1");
}, 20000);

test("blockMs counts the CPU time JavaScript uses, not the time it waits without awaiting", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "alpha" }, fixture, undefined, { blockMs: 200 });
  expect(await days.request("a", "/wait?ms=600")).toMatchObject({ status: 200, body: "waited" });
});

test("an actor whose isolate goes over its limits fails that action and starts again from its last commit", async () => {
  const app = await actorApp();
  await using days = await apps();
  await days.deploy("c", {}, app.dir, app.state, { blockMs: 200 });
  expect(await value(days.request("c", "/add?by=2"))).toBe(2);
  expect(await value(days.request("c", "/spin?ms=5000"))).toEqual({
    error: "ActorRuntimeError: The actor's isolate was stopped: its JavaScript ran for over 200 ms without awaiting",
  });
  // The spin's +1000 never committed.
  expect(await value(days.request("c", "/add?by=1"))).toBe(3);
  expect(await value(days.request("c", "/spin?ms=10"))).toEqual({ count: 1003 });
}, 20000);

test("an actor action that awaits what nothing settles fails, and its actor starts again from its last commit", async () => {
  const app = await actorApp();
  await using days = await apps();
  await days.deploy("c", {}, app.dir, app.state, { actionMs: 500 });
  expect(await value(days.request("c", "/add?by=2"))).toBe(2);
  const started = Date.now();
  expect(await value(days.request("c", "/stall"))).toEqual({
    error: "ActorRuntimeError: The actor's isolate was stopped: its action awaits a promise that nothing can settle",
  });
  // Found at once, not at the action limit.
  expect(Date.now() - started).toBeLessThan(400);
  expect(await value(days.request("c", "/add?by=1"))).toBe(3);
  expect(await value(days.request("c", "/stall?ms=5000"))).toEqual({
    error: "ActorRuntimeError: The actor's isolate was stopped: its action ran for over 500 ms",
  });
  // Neither stall's +1000 committed.
  expect(await value(days.request("c", "/add?by=1"))).toBe(4);
  expect(await value(days.request("c", "/stall?ms=10"))).toEqual({ count: 1004 });
}, 20000);

test("a config with an unknown key fails at start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "days-config-"));
  const config = join(dir, "days.json");
  await writeFile(config, JSON.stringify({ listen: "127.0.0.1:0", admin: join(dir, "admin.sock"), drainTimeout: 3 }));
  const child = spawn(daysBinary(), ["--apps", config], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
  expect(await new Promise((resolve) => child.on("close", resolve))).not.toBe(0);
  expect(stderr).toContain("unknown field `drainTimeout`");
  await rm(dir, { recursive: true, force: true });
});

test("a deploy's limits must be known and above 0", async () => {
  await using days = await apps();
  expect((await days.deploy("a", {}, fixture, undefined, { heapMb: 0 })).status).toBe(400);
  expect((await days.deploy("a", {}, fixture, undefined, { memoryMb: 64 })).status).toBe(400);
});

test("an app without limits gets Workers' 128 MiB heap, instead of taking days down", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "alpha" });
  expect((await days.request("a", "/hog")).status).toBe(500);
  expect((await days.request("a", "/hello?id=1")).body).toBe("hello, alpha from 1");
}, 20000);

test("only an app isolate without a heap limit gets node:sqlite, whose memory the limit would not count", async () => {
  await using days = await apps();
  await days.deploy("limited", {});
  await days.deploy("unlimited", {}, fixture, undefined, { heapMb: null });
  expect(JSON.parse((await days.request("limited", "/sqlite")).body)).toEqual({
    error: expect.stringContaining("without a heap limit"),
  });
  expect(JSON.parse((await days.request("unlimited", "/sqlite")).body)).toEqual({ two: 2 });
});

test("an app that keeps going over its limits starts again after a delay, answering 503 meanwhile", async () => {
  await using days = await apps();
  await days.deploy("a", { NAME: "alpha" }, fixture, undefined, { blockMs: 100 });
  // The first stop starts the next version at once.
  expect((await days.request("a", "/spin?ms=5000")).status).toBe(500);
  expect((await days.request("a", "/spin?ms=5000")).status).toBe(500);
  // The second stop in a row waits a second.
  const waiting = await days.request("a", "/hello");
  expect(waiting).toMatchObject({ status: 503, body: 'App "a" is restarting\n' });
  expect(waiting.headers["retry-after"]).toBe("1");
  await vi.waitFor(async () => expect((await days.request("a", "/hello?id=1")).body).toBe("hello, alpha from 1"), { timeout: 5000 });
}, 20000);

/** An upstream that answers the identity headers it got, and redirects `/hop?to=<url>`. */
const identityServer = async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://upstream");
    request.resume();
    if (url.pathname === "/hop") response.writeHead(302, { location: url.searchParams.get("to")! }).end();
    else response.end(JSON.stringify({ app: request.headers["x-app-id"] ?? null, from: request.headers["x-from"] ?? null }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
};

test("an app carries its deploy's outbound headers to their origin only, and they change without a reload", async () => {
  using own = await identityServer();
  using other = await identityServer();
  const deployments = join(await mkdtemp(join(tmpdir(), "days-outbound-")), "deployments.json");
  const seen = async (days: Awaited<ReturnType<typeof apps>>, to: string) =>
    JSON.parse(((await value(days.request("a", `/fetch?to=${encodeURIComponent(to)}`))) as { body: string }).body) as unknown;
  const identity = (app: string) => [{ origin: own.origin, headers: { "x-app-id": app, "x-from": "days" } }];
  {
    await using days = await apps({ deployments });
    const deployed = await call(days.admin, "PUT", "/apps/a", JSON.stringify({ dir: fixture, env: {}, outbound: identity("a") }));
    expect(deployed.status, deployed.body).toBe(200);
    // Over the app's own x-from header.
    expect(await seen(days, `${own.origin}/id`)).toEqual({ app: "a", from: "days" });
    expect(await seen(days, `${other.origin}/id`)).toEqual({ app: null, from: "app" });
    // A redirect keeps them within their origin only.
    expect(await seen(days, `${own.origin}/hop?to=${encodeURIComponent(`${own.origin}/id`)}`)).toEqual({ app: "a", from: "days" });
    expect(await seen(days, `${own.origin}/hop?to=${encodeURIComponent(`${other.origin}/id`)}`)).toEqual({ app: null, from: "app" });

    // Renewed in the running version: a request in flight across the change still finishes.
    const slow = days.open("a", "/slow?ms=300&id=kept");
    slow.request.end();
    expect(await call(days.admin, "PUT", "/apps/a/outbound", JSON.stringify(identity("a2")))).toMatchObject({ status: 200 });
    expect(await read(await slow.answered)).toMatchObject({ status: 200, body: JSON.stringify({ id: "kept" }) });
    expect(await seen(days, `${own.origin}/id`)).toEqual({ app: "a2", from: "days" });

    expect((await call(days.admin, "PUT", "/apps/a/outbound", JSON.stringify([{ origin: `${own.origin}/path`, headers: {} }]))).status).toBe(400);
    expect((await call(days.admin, "PUT", "/apps/a/outbound", JSON.stringify([{ origin: own.origin, headers: { host: "x" } }]))).status).toBe(400);
    expect((await call(days.admin, "PUT", "/apps/b/outbound", "[]")).status).toBe(404);
  }
  // The deployments file keeps the renewed identity.
  await using days = await apps({ deployments });
  expect(await seen(days, `${own.origin}/id`)).toEqual({ app: "a2", from: "days" });
}, 20000);

test("an actor gives its isolate up once idle or used longest ago, and keeps its state", async () => {
  const app = await actorApp();
  await using days = await apps();
  const deploy = (actors: object) => call(days.admin, "PUT", "/apps/a", JSON.stringify({ dir: app.dir, env: {}, state: app.state, actors }));
  const isolate = async (name: string) => (await value(days.request("a", `/isolate?name=${name}`))) as { isolate: string; count: number };

  expect((await deploy({ idleMs: 300, maxIsolates: null })).status).toBe(200);
  const first = await isolate("x");
  // Used again before it was idle that long: the same isolate.
  expect(await isolate("x")).toEqual({ isolate: first.isolate, count: 2 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const after = await isolate("x");
  expect(after.isolate).not.toBe(first.isolate);
  expect(after.count).toBe(3);

  expect((await deploy({ idleMs: null, maxIsolates: 1 })).status).toBe(200);
  const x = await isolate("x");
  expect((await isolate("x")).isolate).toBe(x.isolate);
  // A second actor takes the only isolate; the first comes back in a new one, from its last commit.
  await isolate("y");
  expect(await isolate("x")).toMatchObject({ count: x.count + 2 });
  expect((await isolate("x")).isolate).not.toBe(x.isolate);

  expect((await deploy({ maxIsolates: 0 })).status).toBe(400);
  expect((await deploy({ pools: 1 })).status).toBe(400);
}, 20000);

test("an app's actors fetch with the app's outbound headers, renewed with the app's", async () => {
  using own = await identityServer();
  using other = await identityServer();
  const app = await actorApp();
  await using days = await apps();
  const deploy = (id: string) =>
    call(days.admin, "PUT", "/apps/a", JSON.stringify({ dir: app.dir, env: {}, state: app.state, outbound: [{ origin: own.origin, headers: { "x-app-id": id, "x-from": "days" } }] }));
  const seen = (to: string) => value(days.request("a", `/fetch?to=${encodeURIComponent(to)}`));
  expect((await deploy("a")).status).toBe(200);
  expect(await seen(`${own.origin}/id`)).toEqual({ app: "a", from: "days" });
  expect(await seen(`${other.origin}/id`)).toEqual({ app: null, from: "actor" });
  // The actor's isolate is already running: the new headers reach it without a reload.
  expect((await call(days.admin, "PUT", "/apps/a/outbound", JSON.stringify([{ origin: own.origin, headers: { "x-app-id": "a2" } }]))).status).toBe(200);
  expect(await seen(`${own.origin}/id`)).toEqual({ app: "a2", from: "actor" });
}, 20000);

test("days sends each request's spans and logs, its actors' and fetch calls' included, to --telemetry", async () => {
  const records: Record<string, unknown>[] = [];
  const collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/telemetry") {
        for (const line of Buffer.concat(chunks).toString().split("\n")) if (line) records.push(JSON.parse(line));
        response.end();
      } else {
        // Echoes the trace context the fetch carried.
        response.end(String(request.headers.traceparent));
      }
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  const app = await actorApp();
  const caller = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
  let echoed: string;
  try {
    {
      await using days = await apps({ telemetry: `${origin}/telemetry` });
      expect((await days.deploy("a", {}, app.dir, app.state)).status).toBe(200);
      const answer = await new Promise<Answer>((resolve, reject) => {
        const request = httpRequest({
          ...days.listen,
          path: `/apps/a/fetch?to=${encodeURIComponent(`${origin}/echo`)}`,
          headers: { traceparent: `00-${caller.traceId}-${caller.spanId}-01` },
        }, (response) => read(response).then(resolve, reject));
        request.on("error", reject);
        request.end();
      });
      expect(answer.status, answer.body).toBe(200);
      echoed = answer.body;
    }
    // days sent what was queued before it exited.
    const spans = records.filter((record) => record.signal === "traces");
    const server = spans.find((span) => span.kind === 2 && String(span.url).includes("/apps/a/fetch"));
    expect(server).toMatchObject({
      app: "a", trace_id: caller.traceId, parent_span_id: caller.spanId, parent_remote: true, http_status: 200, ok: true,
    });
    expect(typeof server!.node).toBe("string");
    const action = spans.find((span) => span.name === "days/test/Counter.fetch");
    expect(action).toMatchObject({ kind: 2, trace_id: caller.traceId, parent_span_id: server!.span_id, parent_remote: false });
    expect(action!.cell).toEqual(expect.any(String));
    const client = spans.find((span) => span.kind === 3);
    expect(client).toMatchObject({ trace_id: caller.traceId, parent_span_id: action!.span_id, http_status: 200, url: `${origin}/echo` });
    expect(echoed).toBe(`00-${caller.traceId}-${client!.span_id}-01`);
    const log = records.find((record) => record.signal === "logs" && String(record.body).startsWith("fetching"));
    expect(log).toMatchObject({ app: "a", trace_id: caller.traceId, span_id: action!.span_id });
  } finally {
    collector.closeAllConnections();
    collector.close();
  }
}, 20000);

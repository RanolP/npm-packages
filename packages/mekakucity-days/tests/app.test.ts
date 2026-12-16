import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { daysBinary } from "../src/binary.js";

type Reply = { id: number; t: "response"; status: number; headers: [string, string][]; body: string } | { id: number; t: "error"; message: string };

/** Starts `days --app` on the fixture app, sends `requests` at once and collects the replies in arrival order. */
const serve = async (requests: { method?: string; path: string; body?: string }[]) => {
  const app = fileURLToPath(new URL("./fixtures/app", import.meta.url));
  const child = spawn(daysBinary(), ["--app", app, "--env", JSON.stringify({ NAME: "days" })], { stdio: ["pipe", "pipe", "inherit"] });
  const replies: Reply[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => replies.push(JSON.parse(line)));
  requests.forEach(({ method = "GET", path, body }, id) => {
    const encoded = body === undefined ? null : Buffer.from(body).toString("base64");
    child.stdin.write(`${JSON.stringify({ id, method, url: `http://app.local${path}`, headers: [], body: encoded })}\n`);
  });
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(0);
  return replies;
};

const text = (reply: Reply | undefined) => (reply?.t === "response" ? Buffer.from(reply.body, "base64").toString() : reply);

test("an app isolate runs a Worker bundle's fetch handler with its bindings and Node built-ins", async () => {
  const replies = await serve([
    { path: "/hello?id=a" },
    { method: "POST", path: "/digest", body: "días ✓" },
    { path: "/hello.txt" },
    { path: "/missing.txt" },
    { path: "/throw" },
  ]);
  const byId = (id: number) => replies.find((reply) => reply.id === id);
  expect(text(byId(0))).toBe("hello, days from a");
  expect(JSON.parse(text(byId(1)) as string)).toEqual({
    sha256: "eaf5cc4ce8315dd50dbf26f5237a8996934f11fb3288ef2d3bf1bb0a5444d236",
    base64url: "ZMOtYXMg4pyT",
  });
  expect(text(byId(2))).toBe("static file\n");
  expect(byId(3)).toMatchObject({ t: "response", status: 404 });
  expect(byId(4)).toMatchObject({ t: "error", message: expect.stringContaining("handler failed") });
});

test("requests run concurrently and each keeps its own async context", async () => {
  const replies = await serve([{ path: "/slow?id=first&ms=100" }, { path: "/slow?id=second&ms=0" }]);
  expect(replies.map((reply) => [reply.id, JSON.parse(text(reply) as string).id])).toEqual([
    [1, "second"],
    [0, "first"],
  ]);
});

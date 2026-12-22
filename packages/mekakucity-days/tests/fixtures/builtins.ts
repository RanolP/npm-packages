import { Actor, action, actor } from "@mekakucity/actors";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import process from "node:process";
// Unprefixed, as packages such as OpenTelemetry import them.
import { AsyncLocalStorage } from "async_hooks";
import { posix } from "path";
import { Readable } from "stream";
// Default imports and util's other exports, as bundlers such as Vite emit them.
import asyncHooks from "node:async_hooks";
import util, { inspect } from "node:util";
// Not in days isolates: importing works, using it throws.
import { promises as fs } from "fs";

@actor("days/test/Builtins")
export class Builtins extends Actor<Builtins, {}> {
  /** `process.env[key]`, which the runtime's `env` sets. */
  @action async env(key: string): Promise<string | null> {
    return process.env[key] ?? null;
  }

  /** Uses web APIs and the Node built-ins an app isolate has. */
  @action async probe(): Promise<Record<string, string>> {
    const emitter = new EventEmitter();
    const storage = new AsyncLocalStorage<string>();
    let heard = "";
    emitter.on("x", (value: string) => (heard = value));
    emitter.emit("x", "ok");
    return {
      base64: Buffer.from("hi").toString("base64"),
      sha256: createHash("sha256").update("a").digest("hex").slice(0, 8),
      heard,
      env: typeof process.env,
      text: await new Response("body").text(),
      url: new URL("/p", "https://example.com").href,
      store: await storage.run("kept", async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return storage.getStore() ?? "lost";
      }),
      path: posix.join("/a", "../b"),
      stream: (await Readable.from(["x", "y"]).toArray()).join(""),
      util: `${inspect({ a: 1 })} ${util.format("%s!", "x")} ${typeof asyncHooks.AsyncLocalStorage}`,
      unavailable: await (async () => fs.readFile("x"))().then(() => "read", (error: Error) => error.message),
    };
  }
}

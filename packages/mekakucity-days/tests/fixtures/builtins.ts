import { Actor, action, actor } from "@mekakucity/actors";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import process from "node:process";

@actor("days/test/Builtins")
export class Builtins extends Actor<Builtins, {}> {
  /** Uses web APIs and the Node built-ins an app isolate has. */
  @action async probe(): Promise<Record<string, string>> {
    const emitter = new EventEmitter();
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
    };
  }
}

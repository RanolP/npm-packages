import "@mekakucity/actors/polyfill";
import { Actor, action, actor, state } from "@mekakucity/actors";
import { createActorRuntime, describeActorTarget, type KatsudouActorRuntime } from "../../src/index.js";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import * as childProcess from "node:child_process";
import http from "node:http";
import net from "node:net";
import { builtins, consoleLog, inspection, ordering, packages, webcryptoCase, zlibCase } from "./cases.js";

@actor("Files")
class Files extends Actor<Files, Record<string, never>> {
  @state accessor writes = 0;

  @action async spike(): Promise<{ joined: string; emitted: string[] }> {
    const emitter = new EventEmitter();
    const emitted: string[] = [];
    emitter.on("x", (value: string) => emitted.push(value));
    emitter.emit("x", "one");
    return { joined: path.join("/a", "b", "../c"), emitted };
  }

  @action async writeNotes(): Promise<void> {
    await fsp.mkdir("/notes", { recursive: true });
    await fsp.writeFile(path.join("/notes", "a.txt"), "hello");
    await fsp.appendFile("/notes/a.txt", " world");
    await fsp.mkdir("/notes/sub", { recursive: true });
    this.writes += 1;
  }

  private async mixedOps(): Promise<string[]> {
    await fsp.mkdir("/m", { recursive: true });
    const order: string[] = [];
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 30; i++) {
      const op =
        i % 3 === 0 ? fsp.writeFile(`/m/f${i}.txt`, `v${i}`)
        : i % 3 === 1 ? fsp.readFile(`/m/f${i - 1}.txt`, "utf8").catch(() => "missing")
        : fsp.stat("/m").then(() => "s");
      ops.push(op.then(() => order.push(String(i))));
    }
    await Promise.all(ops);
    return order;
  }

  @action async mixed(): Promise<string[]> {
    return this.mixedOps();
  }

  @action async mixedSlow(): Promise<string[]> {
    const order = await this.mixedOps();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return order;
  }

  @action async writeThenThrow(): Promise<void> {
    await fsp.mkdir("/notes", { recursive: true });
    await fsp.writeFile("/notes/b.txt", "doomed");
    this.writes += 100;
    throw new Error("boom after write");
  }

  @action async hasB(): Promise<{ exists: boolean; syncExists: boolean; writes: number }> {
    return { exists: await fsp.access("/notes/b.txt").then(() => true, () => false), syncExists: existsSync("/notes/b.txt"), writes: this.writes };
  }

  @action async writeThenWait(): Promise<void> {
    await fsp.mkdir("/notes", { recursive: true });
    await fsp.appendFile("/notes/c.txt", "line\n");
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  @action async readC(): Promise<{ content: string; version: number }> {
    return { content: await fsp.readFile("/notes/c.txt", "utf8"), version: this.writes };
  }

  @action async hashAndRandom(url: string): Promise<{ digest: string; random: string }> {
    const digest = createHash("sha256").update("katsudou").digest("hex");
    const random = randomBytes(16).toString("hex");
    await fetch(url, { method: "POST", body: random });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return { digest, random };
  }

  @action async builtins(): Promise<string> {
    return JSON.stringify(await builtins());
  }

  @action async ordering(): Promise<string> {
    return JSON.stringify(await ordering());
  }

  @action async inspection(): Promise<string> {
    return JSON.stringify(inspection());
  }

  @action async consoleLog(): Promise<string> {
    return JSON.stringify(consoleLog());
  }

  @action async zlibCase(): Promise<string> {
    return JSON.stringify(await zlibCase());
  }

  @action async webcryptoCase(): Promise<string> {
    return JSON.stringify(await webcryptoCase());
  }

  @action async webcryptoUnsupported(): Promise<string> {
    const subtle: any = globalThis.crypto.subtle;
    const calls: Record<string, () => unknown> = {
      generateKeyRsa: () => subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["encrypt"]),
      exportKey: () => subtle.exportKey("raw", {}),
      deriveBits: () => subtle.deriveBits({ name: "PBKDF2" }, {}, 8),
      importKeyRsa: () => subtle.importKey("raw", new Uint8Array(4), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]),
      importKeyJwk: () => subtle.importKey("jwk", {}, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
    const out: Record<string, string> = {};
    for (const [name, call] of Object.entries(calls)) {
      try {
        await call();
        out[name] = "no error";
      } catch (e: any) {
        out[name] = String(e.message);
      }
    }
    return JSON.stringify(out);
  }

  @action async packages(): Promise<string> {
    return JSON.stringify(await packages());
  }

  @action async childProcessStub(): Promise<{ imported: string; message: string }> {
    let message = "did not throw";
    try {
      childProcess.spawn("echo", ["hi"]);
    } catch (error) {
      message = (error as Error).message;
    }
    return { imported: typeof childProcess.spawn, message };
  }

  @action async unsupportedStubs(): Promise<string[]> {
    const messages: string[] = [];
    for (const call of [() => http.request("http://127.0.0.1/"), () => net.connect(1, "127.0.0.1")]) {
      try {
        call();
        messages.push("did not throw");
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    return messages;
  }

  @action async readNotes(): Promise<{ content: string; list: string[]; size: number }> {
    const content = await fsp.readFile("/notes/a.txt", "utf8");
    const list = await fsp.readdir("/notes");
    const info = await fsp.stat("/notes/a.txt");
    return { content, list, size: info.size };
  }
}

let runtime: KatsudouActorRuntime | undefined;

Object.assign(globalThis, {
  __katsudouDescribe: describeActorTarget,
  __katsudouCreate: (type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array): void => {
    runtime = createActorRuntime(type, id, snapshot, input);
  },
  __katsudouCapture: (): Uint8Array => {
    if (!runtime) throw new Error("Katsudou actor runtime has not been created");
    return runtime.captureState();
  },
  __katsudouInvoke: (actionName: string, args: unknown[]): Promise<unknown> => {
    if (!runtime) throw new Error("Katsudou actor runtime has not been created");
    return runtime.invoke(actionName, args);
  },
});

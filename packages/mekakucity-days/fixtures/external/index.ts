import "@mekakucity/actors/polyfill";
import { Actor, action, actor } from "@mekakucity/actors";
import { createActorRuntime, describeActorTarget, type DaysActorRuntime } from "../../src/index.js";
import { createHash } from "node:crypto";
import { exec, execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile) as (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const shell = promisify(exec) as (command: string) => Promise<{ stdout: string; stderr: string }>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

@actor("External")
class External extends Actor<External, Record<string, never>> {
  /** a) ffmpeg generates its input in /scratch, transcodes it, and the result is copied into the durable overlay. */
  @action async transcode(): Promise<{ sha256: string; size: number }> {
    await run("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=64x48:rate=10", "-pix_fmt", "yuv420p", "-c:v", "mpeg4", "/scratch/in.mp4"]);
    await run("ffmpeg", ["-y", "-i", "/scratch/in.mp4", "-vf", "scale=32:24", "-c:v", "mpeg4", "/scratch/out.mp4"]);
    const bytes = readFileSync("/scratch/out.mp4");
    mkdirSync("/out", { recursive: true });
    writeFileSync("/out/out.mp4", bytes);
    return { sha256: sha256(bytes), size: bytes.length };
  }

  @action async overlayHash(): Promise<{ sha256: string; size: number }> {
    const bytes = readFileSync("/out/out.mp4");
    return { sha256: sha256(bytes), size: bytes.length };
  }

  /** b) a long ffmpeg at real time, so a crash lands while it runs. */
  @action async long(seconds: number): Promise<string> {
    const { stderr } = await run("ffmpeg", ["-re", "-f", "lavfi", "-i", `testsrc=duration=${seconds}:size=64x48:rate=10`, "-f", "null", "-"]);
    return stderr.includes("frame=") ? "done" : "no progress";
  }

  /** c) a process, then a timer to crash in. */
  @action async versionThenTimer(): Promise<string> {
    const { stdout } = await run("ffmpeg", ["-version"]);
    await sleep(1500);
    return stdout;
  }

  /** h) a shell pipeline is one process op; then a timer to crash in. */
  @action async shellThenTimer(): Promise<string> {
    const { stdout } = await shell("ffmpeg -version | head -1");
    await sleep(1500);
    return stdout;
  }

  /** i) a symlink left in /scratch that leads outside must not let a write escape. */
  @action async symlinkEscape(outside: string): Promise<string> {
    execFileSync("ln", ["-s", outside, "/scratch/link"]);
    try {
      writeFileSync("/scratch/link", "x");
      return "wrote";
    } catch (error) {
      return String((error as { code?: string }).code ?? error);
    }
  }

  /** g) */
  @action async environment(): Promise<string> {
    const { stdout } = await run("showenv", []);
    return stdout;
  }
}

let runtime: DaysActorRuntime | undefined;

Object.assign(globalThis, {
  __daysDescribe: describeActorTarget,
  __daysCreate: (type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array): void => {
    runtime = createActorRuntime(type, id, snapshot, input);
  },
  __daysCapture: (): Uint8Array => {
    if (!runtime) throw new Error("Days actor runtime has not been created");
    return runtime.captureState();
  },
  __daysInvoke: (actionName: string, args: unknown[]): Promise<unknown> => {
    if (!runtime) throw new Error("Days actor runtime has not been created");
    return runtime.invoke(actionName, args);
  },
});

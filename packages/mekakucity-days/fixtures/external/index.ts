import "@mekakucity/actors/polyfill";
import { Actor, action, actor } from "@mekakucity/actors";
import { createActorRuntime, describeActorTarget, type KatsudouActorRuntime } from "../../src/index.js";
import { createHash } from "node:crypto";
import { exec, execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { Index, MetricKind, ScalarKind } from "usearch";

const run = promisify(execFile) as (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const shell = promisify(exec) as (command: string) => Promise<{ stdout: string; stderr: string }>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const DIMENSIONS = 16;
const COUNT = 1000;

// xorshift32: seeded and identical to fixtures/external/run-in-node.mjs, so both sides search the same data.
function vectors(): Float32Array {
  let state = 2463534242;
  const next = (): number => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
  const data = new Float32Array(COUNT * DIMENSIONS);
  for (let at = 0; at < data.length; at += 1) data[at] = next();
  return data;
}

function build(data: Float32Array): Index {
  const index = new Index(DIMENSIONS, MetricKind.L2sq, ScalarKind.F32, 16, 128, 64);
  for (let key = 0; key < COUNT; key += 1) {
    index.add(BigInt(key), data.subarray(key * DIMENSIONS, (key + 1) * DIMENSIONS), 1);
  }
  return index;
}

const query = (data: Float32Array): Float32Array => data.subarray(7 * DIMENSIONS, 8 * DIMENSIONS);
const ids = (index: Index, data: Float32Array): number[] => Array.from(index.search(query(data), 5, 1).keys, Number);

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

  /** d) */
  @action async vector(): Promise<number[]> {
    const data = vectors();
    return ids(build(data), data);
  }

  /** e) native calls, then a timer to crash in; replay must not run them again. */
  @action async vectorThenTimer(): Promise<number[]> {
    const data = vectors();
    const found = ids(build(data), data);
    await sleep(1500);
    return found;
  }

  /** f) the index crosses a timer, so after a crash it is a handle from replay. */
  @action async vectorDead(): Promise<number[]> {
    const data = vectors();
    const index = build(data);
    await sleep(1500);
    return ids(index, data);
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

  /** Measurement only: n searches on one index, so the journal cost of one search is the difference between n values. */
  @action async searches(n: number): Promise<number> {
    const data = vectors();
    const index = build(data);
    let last: number[] = [];
    for (let at = 0; at < n; at += 1) last = ids(index, data);
    return last.length;
  }

  /** g) */
  @action async environment(): Promise<string> {
    const { stdout } = await run("showenv", []);
    return stdout;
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

// Takes the place of @vitest/snapshot's environment in the worker bundle. The original checks files with the
// synchronous existsSync, which an isolate cannot ask the pool for; this one asks and treats ENOENT as missing.
import { basename, dirname, isAbsolute, join, resolve } from "pathe";
import { ask } from "./channel.js";

const missing = (error: unknown): boolean => (error as { code?: string }).code === "ENOENT";

export class NodeSnapshotEnvironment {
  readonly options: { snapshotsDirName?: string };

  constructor(options: { snapshotsDirName?: string } = {}) {
    this.options = options;
  }

  getVersion(): string {
    return "1";
  }

  getHeader(): string {
    return `// Snapshot v${this.getVersion()}`;
  }

  async resolveRawPath(testPath: string, rawPath: string): Promise<string> {
    return isAbsolute(rawPath) ? rawPath : resolve(dirname(testPath), rawPath);
  }

  async resolvePath(filepath: string): Promise<string> {
    return join(join(dirname(filepath), this.options.snapshotsDirName ?? "__snapshots__"), `${basename(filepath)}.snap`);
  }

  async prepareDirectory(dirPath: string): Promise<void> {
    await ask({ t: "mkdir", path: dirPath });
  }

  async saveSnapshotFile(filepath: string, snapshot: string): Promise<void> {
    await ask({ t: "mkdir", path: dirname(filepath) });
    await ask({ t: "writeFile", path: filepath, text: snapshot });
  }

  async readSnapshotFile(filepath: string): Promise<string | null> {
    try {
      return (await ask({ t: "readFile", path: filepath })) as string;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async removeSnapshotFile(filepath: string): Promise<void> {
    try {
      await ask({ t: "unlink", path: filepath });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

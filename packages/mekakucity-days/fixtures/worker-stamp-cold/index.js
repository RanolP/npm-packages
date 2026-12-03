import { createHash } from "node:crypto";

// A live cppgc object at load time keeps this bundle off the snapshot path: the control for worker-stamp.
const hasher = createHash("sha256");
hasher.update("a").digest("hex");
const startedAt = Date.now();
const id = crypto.randomUUID();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  async fetch() {
    await sleep(5);
    return Response.json({ startedAt, id });
  },
};

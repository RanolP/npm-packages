import { createHash } from "node:crypto";

// A live cppgc object at load time: V8 aborts the process when asked to snapshot this heap.
const hasher = createHash("sha256");
const digest = hasher.update("a").digest("hex");

export default {
  fetch() {
    return new Response(digest);
  },
};

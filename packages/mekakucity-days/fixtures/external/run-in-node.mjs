// The same search as fixtures/external/index.ts (vector), run under plain node; prints the ids as JSON.
import { Index, MetricKind, ScalarKind } from "usearch";

const DIMENSIONS = 16;
const COUNT = 1000;
let state = 2463534242;
const next = () => {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state / 4294967296;
};
const data = new Float32Array(COUNT * DIMENSIONS);
for (let at = 0; at < data.length; at += 1) data[at] = next();
const index = new Index(DIMENSIONS, MetricKind.L2sq, ScalarKind.F32, 16, 128, 64);
for (let key = 0; key < COUNT; key += 1) index.add(BigInt(key), data.subarray(key * DIMENSIONS, (key + 1) * DIMENSIONS), 1);
console.log(JSON.stringify(Array.from(index.search(data.subarray(7 * DIMENSIONS, 8 * DIMENSIONS), 5, 1).keys, Number)));

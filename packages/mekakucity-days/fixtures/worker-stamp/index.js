// Module-level state read from the clock, the RNG and the timers: a fresh process evaluates it again on every invocation.
const startedAt = Date.now();
const id = crypto.randomUUID();
const topRandom = Math.random();
const topPerf = performance.now();
const origin = performance.timeOrigin;
const topHr = process.hrtime();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  async fetch() {
    await sleep(5);
    return Response.json({
      startedAt, id, topRandom, topPerf, origin, topHr,
      handlerRandom: Math.random(),
      handlerPerf: performance.now(),
      handlerHr: process.hrtime(),
    });
  },
};

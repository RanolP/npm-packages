export const isMainThread = true;
export const parentPort = null;
export const workerData = null;
export const threadId = 0;
export const resourceLimits = {};
export const MessageChannel = globalThis.MessageChannel;
export const MessagePort = globalThis.MessagePort;
export const BroadcastChannel = globalThis.BroadcastChannel;
export class Worker {
  constructor() {
    throw new Error("worker_threads.Worker is not available in the test heap");
  }
}
export const setEnvironmentData = () => {};
export const getEnvironmentData = () => undefined;

export default {
  isMainThread, parentPort, workerData, threadId, resourceLimits, MessageChannel, MessagePort, BroadcastChannel, Worker,
  setEnvironmentData, getEnvironmentData,
};

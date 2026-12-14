export const performance = globalThis.performance;
export class PerformanceObserver {
  observe() {}
  disconnect() {}
}
export const monitorEventLoopDelay = () => ({ enable() {}, disable() {}, percentile: () => 0 });

export default { performance, PerformanceObserver, monitorEventLoopDelay };

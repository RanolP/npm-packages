// katsudou stand-in for deno's internal_binding/stream_wrap.ts. Only node:process reads it (to register
// the shared stream state); sockets and pipes are not available, so no handle classes are defined.
(function () {
const streamBaseState = new Int32Array(5);
return {
  streamBaseState,
  kReadBytesOrError: 0,
  kArrayBufferOffset: 1,
  kBytesWritten: 2,
  kLastWriteWasAsync: 3,
  kNumStreamBaseStateFields: 4,
};
})();

const { serialize: encode, deserialize: decode } = globalThis.__ktest;

export function serialize(value) {
  return globalThis.Buffer.from(encode(value));
}

export function deserialize(buffer) {
  return decode(buffer);
}

export const getHeapStatistics = () => ({
  total_heap_size: 0,
  total_heap_size_executable: 0,
  total_physical_size: 0,
  total_available_size: 0,
  used_heap_size: 0,
  heap_size_limit: 0,
});
export const setFlagsFromString = () => {};
export const cachedDataVersionTag = () => 0;

export default { serialize, deserialize, getHeapStatistics, setFlagsFromString, cachedDataVersionTag };

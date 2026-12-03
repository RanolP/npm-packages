// Stand-in for node:util until the node-compat slice ports it. @mekakucity/actors imports only
// isDeepStrictEqual (for changedStateFields, which the katsudou host does not call yet).
declare const Deno: { readonly core: { serialize(value: unknown): Uint8Array } };

export const isDeepStrictEqual = (a: unknown, b: unknown): boolean => {
  const left = Deno.core.serialize(a);
  const right = Deno.core.serialize(b);
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
};

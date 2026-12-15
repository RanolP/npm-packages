// `node:util` inside an actor isolate: only isDeepStrictEqual, which @mekakucity/actors imports.
import { encode, type Encoded } from "../codec.js";

// Encoded values with object keys, map entries and set items in a fixed order, so equal values print the same.
const canonical = (node: Encoded): string => {
  if (node === null || typeof node !== "object") return JSON.stringify(node);
  const { t, v, k } = node;
  switch (t) {
    case "o":
    case "e": {
      const record = (t === "e" ? (v as { fields: Record<string, Encoded> }).fields : v) as Record<string, Encoded>;
      const head = t === "e" ? JSON.stringify([(v as { name: string }).name, (v as { message: string }).message]) : "";
      return `${t}${head}{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
    }
    case "a":
      return `a[${(v as Encoded[]).map(canonical).join(",")}]`;
    case "s":
      return `s[${(v as Encoded[]).map(canonical).sort().join(",")}]`;
    case "m":
      return `m[${(v as [Encoded, Encoded][]).map(([key, item]) => `${canonical(key)}=>${canonical(item)}`).sort().join(",")}]`;
    case "r":
      return "r";
    default:
      return JSON.stringify([t, v, k]);
  }
};

export const isDeepStrictEqual = (left: unknown, right: unknown): boolean =>
  Object.is(left, right) || canonical(encode(left)) === canonical(encode(right));

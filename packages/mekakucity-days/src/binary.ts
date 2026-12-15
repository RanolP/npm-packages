import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The days host binary built in this package's checkout: the debug build, else the release build. */
export const daysBinary = (): string => {
  for (const profile of ["debug", "release"]) {
    const path = fileURLToPath(new URL(`../target/${profile}/days`, import.meta.url));
    if (existsSync(path)) return path;
  }
  throw new Error("No days host binary: run `cargo build` in packages/mekakucity-days");
};

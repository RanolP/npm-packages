import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const platforms = ["darwin-arm64", "linux-x64", "linux-arm64"];

/**
 * The days host binary. In a checkout of this package, its cargo build (debug, then release); otherwise the
 * binary of the matching `@mekakucity/days-<platform>` package.
 */
export const daysBinary = (): string => {
  if (existsSync(fileURLToPath(new URL("../Cargo.toml", import.meta.url)))) {
    for (const profile of ["debug", "release"]) {
      const path = fileURLToPath(new URL(`../target/${profile}/days`, import.meta.url));
      if (existsSync(path)) return path;
    }
    throw new Error("No days host binary: run `cargo build` in packages/mekakucity-days");
  }
  const platform = `${process.platform}-${process.arch}`;
  if (!platforms.includes(platform)) {
    throw new Error(`@mekakucity/days has no host binary for ${platform}; it ships ${platforms.join(", ")}`);
  }
  let path: string;
  try {
    path = createRequire(import.meta.url).resolve(`@mekakucity/days-${platform}/days`);
  } catch (cause) {
    throw new Error(`@mekakucity/days-${platform} is not installed; reinstall without --no-optional`, { cause });
  }
  try {
    accessSync(path, constants.X_OK);
  } catch {
    // npm packs files outside "bin" without the exec bit.
    chmodSync(path, 0o755);
  }
  return path;
};

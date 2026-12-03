import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SUPPORTED = ["darwin-arm64", "linux-x64", "linux-arm64"];

export const resolveBinary = (): string => {
  const platform = `${process.platform}-${process.arch}`;
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

  // In a checkout, prefer the freshly built binary over any copied platform binary.
  if (existsSync(resolve(packageRoot, "Cargo.toml"))) {
    for (const profile of ["debug", "release"]) {
      const candidate = resolve(packageRoot, "target", profile, "katsudou");
      if (existsSync(candidate)) return candidate;
    }
  }

  if (SUPPORTED.includes(platform)) {
    let found: string | undefined;
    try {
      const resolved = createRequire(import.meta.url).resolve(`@mekakucity/days-${platform}/katsudou`);
      if (existsSync(resolved)) found = resolved;
    } catch {
      // optional platform package absent
    }
    if (found) {
      try {
        accessSync(found, constants.X_OK);
      } catch {
        try {
          // pnpm pack stores files outside "bin" as 0644, so the exec bit is lost.
          chmodSync(found, 0o755);
        } catch (cause) {
          throw new Error(`katsudou binary at ${found} is not executable; run chmod +x on it`, { cause });
        }
      }
      return found;
    }
  }

  throw new Error(
    `no katsudou binary for ${platform}; @mekakucity/days ships binaries for ${SUPPORTED.join(", ")}`,
  );
};

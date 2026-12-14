import real from "knode:fs/promises";
export * from "knode:fs/promises";
import { readFileSync, statSync, realpathSync, existsSync } from "ktest:fs";

export const readFile = async (file, options) => readFileSync(file, options);
export const stat = async (file, options) => statSync(file, options);
export const lstat = stat;
export const realpath = async (file) => realpathSync(file);
export const access = async (file) => {
  if (!existsSync(file)) statSync(file);
};

export default { ...real, readFile, stat, lstat, realpath, access };

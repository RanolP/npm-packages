// The node:fs of @vitest/mocker's search for `__mocks__` files, which checks paths synchronously: it answers from
// the project's files as the pool listed them when the worker started.
import { basename, dirname } from "pathe";
import type { ProjectFiles } from "../../pool-protocol.js";

const files = new Set<string>();
const directories = new Map<string, string[]>();

/** Takes the pool's list of the project's files. */
export const listProject = (project: ProjectFiles): void => {
  for (const directory of project.directories) directories.set(directory, []);
  for (const file of project.files) files.add(file);
  for (const path of [...project.files, ...project.directories]) directories.get(dirname(path))?.push(basename(path));
};

const existsSync = (path: string): boolean => files.has(path) || directories.has(path);

const readdirSync = (path: string): string[] => {
  const names = directories.get(path);
  if (!names) throw Object.assign(new Error(`ENOENT: no such directory, scandir '${path}'`), { code: "ENOENT" });
  return [...names];
};

const statSync = (path: string) => {
  if (!existsSync(path)) throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), { code: "ENOENT" });
  return { isFile: () => files.has(path), isDirectory: () => directories.has(path) };
};

export default { existsSync, readdirSync, statSync };

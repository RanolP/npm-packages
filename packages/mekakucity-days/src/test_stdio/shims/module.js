import { builtinNames, createRequire } from "ktest:cjs";

export { createRequire };
export const builtinModules = builtinNames;
export const isBuiltin = (name) => builtinNames.includes(name.startsWith("node:") ? name.slice(5) : name);

export default { createRequire, builtinModules, isBuiltin };

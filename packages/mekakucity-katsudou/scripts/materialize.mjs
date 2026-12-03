import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pin = JSON.parse(fs.readFileSync(path.join(root, "deno.pin.json"), "utf8"));
const source = path.resolve(process.argv[2] || process.env.KATSUDOU_DENO_SRC || path.join(root, ".deno-src"));
const run = (script, ...args) => execFileSync(process.execPath, [path.join(root, "scripts", script), ...args], { cwd: root, stdio: "inherit" });
for (const patch of pin.patches) {
  fs.mkdirSync(path.dirname(path.join(root, patch.output)), { recursive: true });
  fs.writeFileSync(path.join(root, patch.output), Buffer.concat(patch.sources.map((file) => fs.readFileSync(path.join(source, file)))));
  execFileSync("git", ["apply", "--directory=packages/mekakucity-katsudou", path.join(root, patch.patch)], { cwd: path.resolve(root, "../.."), stdio: "inherit" });
}
run("gen-node-ops.mjs");
run("vendor-node.mjs", "--deno", source, "--commit", pin.commit.slice(0, 12));
run("vendor-node-inspect.mjs", "--tag", "v24.22.1", ...(process.env.KATSUDOU_NODE_INSPECT ? ["--node", process.env.KATSUDOU_NODE_INSPECT] : []));

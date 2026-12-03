import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pin = JSON.parse(fs.readFileSync(path.join(root, "deno.pin.json"), "utf8"));
const source = path.resolve(process.env.KATSUDOU_DENO_SRC || path.join(root, ".deno-src"));
const git = (...args) => execFileSync("git", args, { cwd: source, stdio: "inherit" });
const filesUnder = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(directory, entry.name);
  if (entry.isDirectory()) return filesUnder(full);
  if (!entry.isFile()) throw new Error(`expected regular upstream file: ${full}`);
  return [full];
});
const verify = () => {
  const hash = createHash("sha256");
  const files = pin.directories.flatMap((dir) => filesUnder(path.join(source, dir))).sort();
  for (const file of files) {
    const contents = fs.readFileSync(file);
    hash.update(path.relative(source, file).split(path.sep).join("/") + "\0" + contents.length + "\0");
    hash.update(contents);
  }
  const actual = hash.digest("hex");
  if (actual !== pin.sha256) throw new Error(`Deno source checksum mismatch: expected ${pin.sha256}, received ${actual}`);
};
if (!fs.existsSync(source)) {
  fs.mkdirSync(source, { recursive: true });
  git("init");
  git("remote", "add", "origin", pin.repo);
  git("sparse-checkout", "init", "--no-cone");
  git("sparse-checkout", "set", "--no-cone", ...pin.directories.map((dir) => `/${dir}/`));
  git("fetch", "--depth=1", "origin", pin.commit);
  git("checkout", "--detach", "FETCH_HEAD");
}
verify();
execFileSync(process.execPath, [path.join(root, "scripts/materialize.mjs"), source], { cwd: root, stdio: "inherit" });

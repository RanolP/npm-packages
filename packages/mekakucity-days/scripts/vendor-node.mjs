// Regenerates vendor/node (transpiled deno ext/node polyfills closure) and src/node/vendor_files.rs.
// Usage: node scripts/vendor-node.mjs --deno <path to denoland/deno checkout> --commit <sha>
// Needs ext/node, ext/web, ext/webidl, ext/io, ext/fs, ext/crypto, ext/fetch of the checkout.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const arg = (name) => {
  const index = process.argv.indexOf("--" + name);
  if (index < 0) throw new Error("missing --" + name);
  return process.argv[index + 1];
};
const deno = path.resolve(arg("deno"));
const commit = arg("commit");

// Modules katsudou serves from deno's polyfills; everything they reach is vendored.
const entries = JSON.parse(fs.readFileSync(path.join(root, "scripts/vendor-entries.json"), "utf8"));

const extDirs = {
  deno_node: "ext/node/polyfills",
  deno_web: "ext/web",
  deno_webidl: "ext/webidl",
  deno_io: "ext/io",
  deno_fs: "ext/fs",
  deno_crypto: "ext/crypto",
  deno_fetch: "ext/fetch",
};

// node:x -> file and the lazy ESM / lazy JS membership, from ext/node/lib.rs.
const lib = fs.readFileSync(path.join(deno, "ext/node/lib.rs"), "utf8");
const section = (from, to) => {
  const start = lib.indexOf(from);
  return lib.slice(start, lib.indexOf(to, start)).split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
};
const esmSection = section("lazy_loaded_esm = [", "lazy_loaded_js = [");
const jsSection = section("lazy_loaded_js = [", "synthetic_esm = [");
const synthSection = section("synthetic_esm = [", "options = {");
const nodeEsm = new Map(); // specifier -> file
const nodeJs = new Set(); // file
for (const [, spec, file] of esmSection.matchAll(/"(node:[^"]+)"\s*=\s*"([^"]+)"/g)) nodeEsm.set(spec, file);
for (const [, file] of esmSection.matchAll(/^\s*"([^"=]+)",?\s*$/gm)) nodeEsm.set("ext:deno_node/" + file, file);
for (const [, file] of jsSection.matchAll(/^\s*"([^"=]+)",?\s*$/gm)) nodeJs.add(file);
const synthetic = [...synthSection.matchAll(/"(node:[^"]+)"\s*=\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]);

const fileOf = (spec) => {
  if (spec.startsWith("node:")) {
    const file = nodeEsm.get(spec);
    return file ? path.join(deno, extDirs.deno_node, file) : null;
  }
  const m = /^ext:([a-z_]+)\/(.+)$/.exec(spec);
  if (!m || !extDirs[m[1]]) return null;
  const full = path.join(deno, extDirs[m[1]], m[2]);
  return fs.existsSync(full) ? full : null;
};

const registered = new Map(); // "kind|spec" -> {spec, kind, file}
const unresolved = new Set();
const sources = new Map(); // file -> text
const queue = entries.map((e) => ({ spec: e, kind: "esm" }));
const refRe = /["'](ext:[a-z_]+\/[^"'\s]+|node:[a-z_\/]+)["']/g;
const loadScriptRe = /loadExtScript\(\s*["']([^"']+)["']/g;

while (queue.length) {
  const { spec, kind } = queue.pop();
  const key = kind + "|" + spec;
  if (registered.has(key)) continue;
  if (spec.startsWith("ext:core")) continue;
  const file = fileOf(spec);
  if (!file || file.endsWith(".d.ts")) { unresolved.add(spec); continue; }
  registered.set(key, { spec, kind, file });
  const text = fs.readFileSync(file, "utf8");
  sources.set(file, text);
  const scripts = new Set([...text.matchAll(loadScriptRe)].map((m) => m[1]));
  for (const [, ref] of text.matchAll(refRe)) {
    if (ref === spec) continue;
    let refKind = "esm";
    if (scripts.has(ref)) refKind = "js";
    else if (ref.startsWith("ext:deno_node/") && nodeJs.has(ref.slice("ext:deno_node/".length)) && !nodeEsm.has(ref)) refKind = "js";
    queue.push({ spec: ref, kind: refKind });
  }
}

// Transpile: TypeScript to ES2022, then 7-bit ASCII (deno_core embeds sources as one-byte strings).
const outRoot = path.join(root, "vendor/node");
fs.rmSync(outRoot, { recursive: true, force: true });
const toAscii = (code) => code.replace(/[^\x00-\x7f]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const written = new Map(); // file -> vendor-relative path
for (const [file, text] of sources) {
  const rel = path.relative(deno, file);
  let code = text;
  if (/\.d\.ts$/.test(file)) { console.error("skip declaration file " + file); continue; }
  if (/\.(ts|mts)$/.test(file)) {
    code = ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: false },
      fileName: file,
    }).outputText;
  }
  const target = path.join(outRoot, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, toAscii(code));
  written.set(file, rel);
}

const ops = new Set();
for (const rel of written.values()) {
  for (const [name] of fs.readFileSync(path.join(outRoot, rel), "utf8").matchAll(/\bop_[a-z0-9_]+/g)) ops.add(name);
}
fs.writeFileSync(path.join(root, "vendor/ops-used.txt"), [...ops].sort().join("\n") + "\n");

const list = (kind) => [...registered.values()].filter((r) => r.kind === kind).sort((a, b) => a.spec.localeCompare(b.spec));
const rust = (items) => items
  .map((r) => '        ExtensionFileSource::new(' + JSON.stringify(r.spec) + ', ascii_str_include!(' + JSON.stringify("../../vendor/node/" + written.get(r.file)) + ")),")
  .join("\n");
const usedSynthetic = synthetic.filter(([, backing]) => registered.has("js|" + backing));
const out = "// Generated by scripts/vendor-node.mjs from denoland/deno " + commit + "; do not edit.\n" +
  "use deno_core::{ExtensionFileSource, ascii_str_include};\n\n" +
  "pub(crate) fn lazy_esm() -> Vec<ExtensionFileSource> {\n    vec![\n" + rust(list("esm")) + "\n    ]\n}\n\n" +
  "pub(crate) fn lazy_js() -> Vec<ExtensionFileSource> {\n    vec![\n" + rust(list("js")) + "\n    ]\n}\n\n" +
  "pub(crate) const SYNTHETIC_ESM: &[(&str, &str)] = &[\n" + usedSynthetic.map(([a, b]) => "    (" + JSON.stringify(a) + ", " + JSON.stringify(b) + "),").join("\n") + "\n];\n";
fs.mkdirSync(path.join(root, "src/node"), { recursive: true });
fs.writeFileSync(path.join(root, "src/node/vendor_files.rs"), out);
fs.writeFileSync(path.join(root, "vendor/VENDOR.md"),
  "# Vendored deno node polyfills\n\nSource: https://github.com/denoland/deno at commit " + commit + " (MIT license, Copyright the Deno authors).\n" +
  "Paths: ext/node/polyfills, ext/web, ext/webidl, ext/io, ext/fs, ext/crypto, ext/fetch (JS only). TypeScript is transpiled to ES2022 and non-ASCII characters are escaped; nothing else is changed.\n" +
  "Regenerate: pnpm vendor --deno <checkout> --commit <sha>. Entry modules: scripts/vendor-entries.json.\n");

// Every op the vendored JS names but katsudou has not implemented becomes a stub that throws a named
// error when called, so a module that destructures ops at load time still loads and an ESM
// import of an op name still links.
const implemented = new Set(fs.readFileSync(path.join(root, "src/node/implemented_ops.txt"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean));
// Ops deno_core itself registers; registering them again panics at runtime startup.
for (const n of fs.readFileSync(path.join(root, "src/node/core_ops.txt"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean)) implemented.add(n);
const imported = new Set();
for (const rel of written.values()) {
  for (const m of fs.readFileSync(path.join(outRoot, rel), "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"ext:core\/ops"/g)) {
    for (const n of m[1].split(",")) { const s = n.trim().split(/\s+as\s+/)[0]; if (/^op_/.test(s)) imported.add(s); }
  }
}
fs.writeFileSync(path.join(root, "vendor/ops-imported.txt"), [...imported].sort().join("\n") + "\n");
const stubs = [...new Set([...ops, ...imported])].filter((n) => !implemented.has(n)).sort();
const proc = /child|spawn|ipc|process_|_kill|signal|_run_|pipe/;
const procNames = stubs.filter((n) => proc.test(n));
const otherNames = stubs.filter((n) => !proc.test(n));
const stubSource = "// Generated by scripts/vendor-node.mjs; do not edit. Ops the vendored polyfills name that katsudou does not implement.\n" +
  "use deno_core::{extension, op2};\nuse deno_error::JsErrorBox;\n\n" +
  "macro_rules! stub_ops {\n    ($reason:literal; $($name:ident),* $(,)?) => {\n        $(\n            #[op2(fast)]\n            fn $name() -> Result<(), JsErrorBox> {\n                Err(JsErrorBox::generic(concat!(\"katsudou: \", stringify!($name), \" \", $reason)))\n            }\n        )*\n    };\n}\n\n" +
  'stub_ops!("is not supported by katsudou"; ' + procNames.join(", ") + ");\n" +
  'stub_ops!("is not supported in katsudou"; ' + otherNames.join(", ") + ");\n\n" +
  "extension!(\n    katsudou_node_stubs,\n    ops = [" + stubs.join(", ") + "],\n);\n\npub(crate) fn extension() -> deno_core::Extension {\n    katsudou_node_stubs::init()\n}\n";
fs.writeFileSync(path.join(root, "src/node/stub_ops.rs"), stubSource);
console.log(JSON.stringify({ esm: list("esm").length, js: list("js").length, files: written.size, ops: ops.size, unresolved: [...unresolved].sort() }, null, 1));

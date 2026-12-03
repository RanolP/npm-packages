// Exports the Node-API symbols from the binary so that .node addons dlopen'd into it resolve napi_* against katsudou.
// Same mechanism as denoland/deno ext/napi/build.rs @ 15e499e04b45 (list file + linker flag), with the list generated
// from our own source instead of symbol_exports.json.
use std::{env, fs, path::PathBuf};

fn main() {
    for file in [
        "vendor/VENDOR.md",
        "vendor/ops-imported.txt",
        "vendor/ops-used.txt",
        "vendor/node-inspect/inspect.js",
        "vendor/node-inspect/util_inspect.js",
        "src/node/vendor_files.rs",
        "src/node/stub_ops.rs",
        "src/node/real_ops.rs",
        "src/node/implemented_ops.txt",
        "src/node/ported/buffer.rs",
        "src/node/ported/idna.rs",
        "src/node/ported/winerror.rs",
        "src/node/ported/preview.rs",
        "src/node/ported/url.rs",
        "src/node/ported/zlib.rs",
        "src/napi/util.rs",
        "src/napi/value.rs",
        "src/napi/function.rs",
        "src/napi/js_native_api.rs",
    ] {
        println!("cargo:rerun-if-changed={file}");
        if !std::path::Path::new(file).exists() {
            panic!("run `pnpm -F @mekakucity/katsudou run fetch-deno` first");
        }
    }
    let vendor_files = fs::read_to_string("src/node/vendor_files.rs").unwrap();
    for file in vendor_files.split("ascii_str_include!(\"").skip(1) {
        let file = file.split('"').next().unwrap();
        let path = PathBuf::from("src/node").join(file);
        println!("cargo:rerun-if-changed={}", path.display());
        if !path.exists() {
            panic!("run `pnpm -F @mekakucity/katsudou run fetch-deno` first");
        }
    }
    println!("cargo:rerun-if-changed=src/napi");
    let mut names = Vec::new();
    for file in ["js_native_api.rs", "node_api.rs"] {
        let source = fs::read_to_string(format!("src/napi/{file}")).expect("read napi source");
        for line in source.lines() {
            let Some(rest) = line.strip_prefix("fn ") else { continue };
            let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
            if name.starts_with("napi_") || name.starts_with("node_api_") || name == "node_module_register" {
                names.push(name);
            }
        }
    }
    names.sort();
    names.dedup();
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    if os == "macos" {
        let path = out.join("napi_exports_macos.def");
        fs::write(&path, names.iter().map(|name| format!("_{name}\n")).collect::<String>()).unwrap();
        println!("cargo:rustc-link-arg-bin=katsudou=-Wl,-exported_symbols_list,{}", path.display());
    } else if os == "linux" {
        let path = out.join("napi_exports_linux.def");
        fs::write(&path, format!("{{ {} }};", names.iter().map(|name| format!("\"{name}\";")).collect::<Vec<_>>().join(" "))).unwrap();
        println!("cargo:rustc-link-arg-bin=katsudou=-Wl,--export-dynamic-symbol-list={}", path.display());
    }
}

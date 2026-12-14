// Fails early when the files `pnpm -F @mekakucity/days run fetch-deno` generates are missing.
use std::{fs, path::PathBuf};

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
    ] {
        println!("cargo:rerun-if-changed={file}");
        if !std::path::Path::new(file).exists() {
            panic!("run `pnpm -F @mekakucity/days run fetch-deno` first");
        }
    }
    let vendor_files = fs::read_to_string("src/node/vendor_files.rs").unwrap();
    for file in vendor_files.split("ascii_str_include!(\"").skip(1) {
        let file = file.split('"').next().unwrap();
        let path = PathBuf::from("src/node").join(file);
        println!("cargo:rerun-if-changed={}", path.display());
        if !path.exists() {
            panic!("run `pnpm -F @mekakucity/days run fetch-deno` first");
        }
    }
}

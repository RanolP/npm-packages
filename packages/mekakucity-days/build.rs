//! Snapshots the app isolate's web APIs into `$OUT_DIR/app.snapshot`, which host/app.rs embeds.

#[path = "host/app/extensions.rs"]
#[allow(dead_code)]
mod extensions;

use deno_core::snapshot::{CreateSnapshotOptions, create_snapshot};

fn main() {
    let snapshot = create_snapshot(
        CreateSnapshotOptions {
            cargo_manifest_dir: env!("CARGO_MANIFEST_DIR"),
            startup_snapshot: None,
            skip_op_registration: false,
            extensions: extensions::extensions(),
            extension_transpiler: None,
            with_runtime_cb: None,
        },
        None,
    )
    .expect("app isolate snapshot");
    for file in snapshot.files_loaded_during_snapshot {
        println!("cargo:rerun-if-changed={}", file.display());
    }
    println!("cargo:rerun-if-changed=host/app");
    let out = std::path::Path::new(&std::env::var("OUT_DIR").expect("OUT_DIR")).join("app.snapshot");
    std::fs::write(out, snapshot.output).expect("write the app isolate snapshot");
}

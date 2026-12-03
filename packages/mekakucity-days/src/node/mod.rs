//! Node compatibility: deno's node polyfills (vendored under vendor/node) over katsudou-owned ops.
pub(crate) mod fs_ops;
pub(crate) mod overlay;
pub(crate) mod ported;
pub(crate) mod scratch;
mod real_ops;
mod stub_ops;
mod vendor_files;

use deno_core::{Extension, ExtensionFileSource, ascii_str_include};
use std::borrow::Cow;

const STUBBED: &[&str] = &["node:child_process", "node:module", "node:cluster", "node:dgram", "node:http", "node:http2", "node:https", "node:net", "node:tls", "node:worker_threads"];

/// Everything the polyfills load lazily: nothing is parsed until the first node:* import.
pub(crate) fn extensions() -> Vec<Extension> {
    let mut js = vendor_files::lazy_js();
    js.push(ExtensionFileSource::new("ext:katsudou/worker_fetch.js", ascii_str_include!("js/worker_fetch.js")));
    // katsudou's own node:timers runs on the journaled timers; the vendored one sits on deno_core's wall-clock wheel.
    js.retain(|file| file.specifier != "ext:deno_node/timers.ts");
    js.push(ExtensionFileSource::new("ext:deno_node/timers.ts", ascii_str_include!("js/timers.js")));
    js.retain(|file| file.specifier != "ext:deno_node/internal_binding/stream_wrap.ts");
    js.push(ExtensionFileSource::new("ext:deno_node/internal_binding/stream_wrap.ts", ascii_str_include!("js/stream_wrap.js")));
    js.retain(|file| file.specifier != "ext:deno_crypto/00_crypto.js");
    js.push(ExtensionFileSource::new("ext:deno_crypto/00_crypto.js", ascii_str_include!("js/webcrypto.js")));
    // Formatting is node's own inspect.js, a second vendored source (vendor/node-inspect, see VENDOR.md); the deno web
    // console shim and deno's inspect.mjs are replaced so every consumer of inspect/format goes through it.
    js.retain(|file| file.specifier != "ext:deno_web/01_console.js" && file.specifier != "ext:deno_node/internal/util/inspect.mjs");
    js.push(ExtensionFileSource::new("ext:deno_web/01_console.js", ascii_str_include!("js/console.js")));
    js.push(ExtensionFileSource::new("ext:deno_node/internal/util/inspect.mjs", ascii_str_include!("../../vendor/node-inspect/util_inspect.js")));
    js.push(ExtensionFileSource::new("ext:katsudou/node_inspect.js", ascii_str_include!("../../vendor/node-inspect/inspect.js")));
    js.push(ExtensionFileSource::new("ext:katsudou/inspect_env.js", ascii_str_include!("js/inspect_env.js")));
    // deno's request/response are script-form files; the esm list only evaluates them, loadExtScript needs them here.
    js.push(ExtensionFileSource::new("ext:deno_fetch/23_request.js", ascii_str_include!("../../vendor/node/ext/fetch/23_request.js")));
    js.push(ExtensionFileSource::new("ext:deno_fetch/23_response.js", ascii_str_include!("../../vendor/node/ext/fetch/23_response.js")));
    js.retain(|file| file.specifier != "ext:deno_fetch/22_http_client.js");
    js.push(ExtensionFileSource::new("ext:deno_fetch/22_http_client.js", ascii_str_include!("js/deno_http_client.js")));
    js.push(ExtensionFileSource::new("ext:deno_os/30_os.js", ascii_str_include!("js/deno_os.js")));
    js.push(ExtensionFileSource::new("ext:deno_process/40_process.js", ascii_str_include!("js/deno_process.js")));
    js.push(ExtensionFileSource::new("ext:deno_net/01_net.js", ascii_str_include!("js/deno_net.js")));
    js.push(ExtensionFileSource::new("ext:deno_telemetry/telemetry.ts", ascii_str_include!("js/deno_telemetry.js")));
    js.push(ExtensionFileSource::new("ext:deno_telemetry/util.ts", ascii_str_include!("js/deno_telemetry.js")));
    let mut esm = vendor_files::lazy_esm();
    // Bindings load on first getBinding; the vendored mod.ts pulls net, dns, tls and http2 in up front.
    esm.retain(|file| file.specifier != "ext:deno_node/internal_binding/mod.ts");
    // Modules that need sockets or processes import fine and throw a named error when called.
    esm.retain(|file| !STUBBED.contains(&&*file.specifier));
    esm.retain(|file| file.specifier != "ext:deno_web/01_console.js" && file.specifier != "ext:deno_node/internal/util/inspect.mjs");
    esm.push(ExtensionFileSource::new("node:child_process", ascii_str_include!("js/child_process.js")));
    esm.push(ExtensionFileSource::new("node:module", ascii_str_include!("js/module.js")));
    esm.push(ExtensionFileSource::new("node:cluster", ascii_str_include!("js/stubs/cluster.js")));
    esm.push(ExtensionFileSource::new("node:dgram", ascii_str_include!("js/stubs/dgram.js")));
    esm.push(ExtensionFileSource::new("node:http", ascii_str_include!("js/stubs/http.js")));
    esm.push(ExtensionFileSource::new("node:http2", ascii_str_include!("js/stubs/http2.js")));
    esm.push(ExtensionFileSource::new("node:https", ascii_str_include!("js/stubs/https.js")));
    esm.push(ExtensionFileSource::new("node:net", ascii_str_include!("js/stubs/net.js")));
    esm.push(ExtensionFileSource::new("node:tls", ascii_str_include!("js/stubs/tls.js")));
    esm.push(ExtensionFileSource::new("node:worker_threads", ascii_str_include!("js/stubs/worker_threads.js")));
    esm.push(ExtensionFileSource::new("ext:deno_node/internal_binding/mod.ts", ascii_str_include!("js/internal_binding.js")));
    esm.push(ExtensionFileSource::new("ext:runtime/98_global_scope_shared.js", ascii_str_include!("js/runtime_global_scope.js")));
    let mut files = Extension {
        name: "katsudou_node",
        lazy_loaded_esm_files: Cow::Owned(esm),
        lazy_loaded_js_files: Cow::Owned(js),
        synthetic_esm_modules: Cow::Owned(
            vendor_files::SYNTHETIC_ESM.iter().filter(|(name, _)| !STUBBED.contains(name)).copied().collect(),
        ),
        ..Default::default()
    };
    files.deps = &[];
    vec![real_ops::extension(), stub_ops::extension(), files]
}

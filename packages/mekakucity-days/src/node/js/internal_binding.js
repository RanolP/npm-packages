// katsudou-owned: getBinding loads a binding the first time it is asked for.
// The vendored mod.ts loads all of them (net, dns, tls, http2, ...) up front, which no actor needs.
import { core, primordials } from "ext:core/mod.js";
const { Error, ObjectDefineProperty, ObjectKeys, SafeArrayIterator, StringPrototypeStartsWith } = primordials;
const script = (name) => core.loadExtScript("ext:deno_node/internal_binding/" + name);
const empty = () => ({});
function makeUv() {
    const namespace = script("uv.ts");
    const uv = {};
    for (const key of new SafeArrayIterator(ObjectKeys(namespace))) {
        const value = namespace[key];
        if (StringPrototypeStartsWith(key, "UV_")) {
            ObjectDefineProperty(uv, key, { __proto__: null, value, writable: false, enumerable: true, configurable: false });
        } else {
            uv[key] = value;
        }
    }
    return uv;
}
const loaders = {
    "async_wrap": () => script("async_wrap.ts"),
    "block_list": () => script("block_list.ts").default,
    buffer: () => script("buffer.ts"),
    "cares_wrap": () => script("cares_wrap.ts").default,
    config: empty,
    constants: () => script("constants.ts"),
    contextify: empty,
    credentials: empty,
    crypto: () => script("crypto.ts"),
    errors: empty,
    fs: empty,
    "fs_dir": empty,
    "fs_event_wrap": empty,
    "heap_utils": empty,
    "http_parser": () => script("http_parser.ts"),
    "http2": () => script("http2.ts"),
    icu: empty,
    inspector: () => script("inspector.js"),
    "js_stream": empty,
    messaging: empty,
    "module_wrap": empty,
    "native_module": empty,
    natives: empty,
    options: empty,
    os: empty,
    performance: () => ({ observerCounts: [0, 0, 0, 0, 0, 0, 0, 0, 0] }),
    "pipe_wrap": () => script("pipe_wrap.ts"),
    "process_methods": empty,
    report: empty,
    serdes: empty,
    "signal_wrap": empty,
    "spawn_sync": empty,
    "stream_wrap": () => script("stream_wrap.ts"),
    "string_decoder": () => script("string_decoder.ts"),
    symbols: () => script("symbols.ts"),
    "task_queue": empty,
    "tcp_wrap": () => script("tcp_wrap.ts"),
    timers: () => ({ getLibuvNow: () => Math.floor(performance.now()) }),
    "tls_wrap": empty,
    "trace_events": empty,
    "tty_wrap": () => script("tty_wrap.ts"),
    types: () => script("types.ts"),
    "udp_wrap": () => script("udp_wrap.ts"),
    url: empty,
    util: () => script("util.ts"),
    uv: makeUv,
    v8: empty,
    worker: empty,
    zlib: empty,
};
const loaded = { __proto__: null };
export function getBinding(name) {
    if (!(name in loaders)) {
        throw new Error("No such module: " + name);
    }
    return (loaded[name] ??= loaders[name]());
}

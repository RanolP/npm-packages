//! Module loading for the test heap: bare specifiers resolve from the real filesystem the way node resolves them, files
//! load as ESM or CommonJS, and the node:* builtins that need compat shims resolve to ktest:* sources held here.
use deno_core::{
    ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleSource, ModuleSourceCode, ModuleSpecifier,
    ModuleType, RequestedModuleType, ResolutionKind,
};
use deno_error::JsErrorBox;
use serde_json::Value;
use std::path::{Path, PathBuf};

const BUILTINS: &[&str] = &[
    "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram",
    "diagnostics_channel", "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
    "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring", "readline",
    "readline/promises", "repl", "stream", "stream/promises", "stream/web", "stream/consumers", "string_decoder", "sys", "timers",
    "timers/promises", "tls", "tty", "url", "util", "util/types", "v8", "vm", "worker_threads", "zlib",
];

/// Builtins replaced in the test heap; each source imports the real module as knode:NAME when it wraps it.
const SHIMS: &[(&str, &str)] = &[
    ("vm", include_str!("shims/vm.js")),
    ("v8", include_str!("shims/v8.js")),
    ("tty", include_str!("shims/tty.js")),
    ("module", include_str!("shims/module.js")),
    ("fs", include_str!("shims/fs.js")),
    ("fs/promises", include_str!("shims/fs_promises.js")),
    ("perf_hooks", include_str!("shims/perf_hooks.js")),
    ("worker_threads", include_str!("shims/worker_threads.js")),
    ("console", include_str!("shims/console.js")),
    ("cjs", include_str!("shims/cjs.js")),
    ("builtins", include_str!("shims/builtins.js")),
];

pub(crate) const PRELUDE: &str = include_str!("shims/prelude.js");

fn shim(name: &str) -> Option<&'static str> {
    SHIMS.iter().find(|(known, _)| *known == name).map(|(_, source)| *source)
}

pub(crate) fn is_builtin(name: &str) -> bool {
    BUILTINS.contains(&name)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn is_file(path: &Path) -> bool {
    path.metadata().map(|meta| meta.is_file()).unwrap_or(false)
}

fn real(path: PathBuf) -> PathBuf {
    std::fs::canonicalize(&path).unwrap_or(path)
}

/// The file a path names when required: the file itself, then with an extension, then as a directory.
fn file_or_directory(path: &Path) -> Option<PathBuf> {
    if is_file(path) {
        return Some(real(path.to_path_buf()));
    }
    for ext in [".js", ".json", ".cjs", ".mjs"] {
        let mut name = path.as_os_str().to_owned();
        name.push(ext);
        let candidate = PathBuf::from(name);
        if is_file(&candidate) {
            return Some(real(candidate));
        }
    }
    if path.is_dir() {
        if let Some(main) = read_json(&path.join("package.json")).and_then(|pkg| pkg.get("main")?.as_str().map(str::to_owned)) {
            let main_path = path.join(main);
            if is_file(&main_path) {
                return Some(real(main_path));
            }
            for ext in [".js", ".json", ".cjs"] {
                let mut name = main_path.as_os_str().to_owned();
                name.push(ext);
                if is_file(Path::new(&name)) {
                    return Some(real(PathBuf::from(name)));
                }
            }
            for index in ["index.js", "index.cjs", "index.json"] {
                if is_file(&main_path.join(index)) {
                    return Some(real(main_path.join(index)));
                }
            }
        }
        for index in ["index.js", "index.cjs", "index.json"] {
            if is_file(&path.join(index)) {
                return Some(real(path.join(index)));
            }
        }
    }
    None
}

fn target(value: &Value, package_dir: &Path, wildcard: Option<&str>, conditions: &[&str], from: &Path) -> Option<PathBuf> {
    match value {
        Value::String(path) => {
            let path = match wildcard {
                Some(fill) => path.replace('*', fill),
                None => path.clone(),
            };
            if let Some(relative) = path.strip_prefix("./") {
                let found = package_dir.join(relative);
                return found.exists().then(|| real(found));
            }
            resolve_bare(&path, from, conditions).ok()
        }
        Value::Array(items) => items.iter().find_map(|item| target(item, package_dir, wildcard, conditions, from)),
        Value::Object(map) => map
            .iter()
            .filter(|(key, _)| key.as_str() == "default" || conditions.contains(&key.as_str()))
            .find_map(|(_, inner)| target(inner, package_dir, wildcard, conditions, from)),
        _ => None,
    }
}

/// package.json "exports" / "imports" map lookup: an exact key, else the longest "prefix*suffix" key.
fn map_lookup(map: &Value, key: &str, package_dir: &Path, conditions: &[&str], from: &Path) -> Option<PathBuf> {
    let object = map.as_object()?;
    if let Some(value) = object.get(key) {
        return target(value, package_dir, None, conditions, from);
    }
    let mut best: Option<(&String, &Value, &str)> = None;
    for (pattern, value) in object {
        let Some(star) = pattern.find('*') else { continue };
        let (prefix, suffix) = (&pattern[..star], &pattern[star + 1..]);
        if key.len() >= pattern.len() - 1 && key.starts_with(prefix) && key.ends_with(suffix) {
            let fill = &key[prefix.len()..key.len() - suffix.len()];
            if best.is_none_or(|(known, _, _)| pattern.len() > known.len()) {
                best = Some((pattern, value, fill));
            }
        }
    }
    let (_, value, fill) = best?;
    target(value, package_dir, Some(fill), conditions, from)
}

fn package_exports(exports: &Value, subpath: &str, package_dir: &Path, conditions: &[&str], from: &Path) -> Option<PathBuf> {
    let keyed = exports.as_object().is_some_and(|map| map.keys().any(|key| key.starts_with('.')));
    if keyed {
        map_lookup(exports, subpath, package_dir, conditions, from)
    } else if subpath == "." {
        target(exports, package_dir, None, conditions, from)
    } else {
        None
    }
}

pub(crate) fn nearest_package(start: &Path) -> Option<(PathBuf, Value)> {
    let mut dir = Some(start);
    while let Some(current) = dir {
        let candidate = current.join("package.json");
        if let Some(value) = read_json(&candidate) {
            return Some((current.to_path_buf(), value));
        }
        dir = current.parent();
    }
    None
}

/// Resolves a bare package specifier (or a "#" import) from the directory of `from`; conditions pick the exports branch.
pub(crate) fn resolve_bare(specifier: &str, from: &Path, conditions: &[&str]) -> Result<PathBuf, String> {
    let not_found = || format!("Cannot find module '{specifier}' from {}", from.display());
    if specifier.starts_with('#') {
        let (dir, package) = nearest_package(from).ok_or_else(not_found)?;
        return map_lookup(package.get("imports").ok_or_else(not_found)?, specifier, &dir, conditions, from).ok_or_else(not_found);
    }
    let name = crate::modules::package_of(specifier);
    let subpath = format!(".{}", &specifier[name.len()..]);
    let mut dir = Some(from);
    while let Some(current) = dir {
        let package_dir = current.join("node_modules").join(name);
        if package_dir.is_dir() {
            let package_dir = real(package_dir);
            let package = read_json(&package_dir.join("package.json")).unwrap_or(Value::Null);
            if let Some(exports) = package.get("exports") {
                return package_exports(exports, &subpath, &package_dir, conditions, from).ok_or_else(|| {
                    format!("Package subpath '{subpath}' is not defined by exports in {}", package_dir.join("package.json").display())
                });
            }
            if let Some(found) = file_or_directory(&package_dir.join(&subpath)) {
                return Ok(found);
            }
        }
        dir = current.parent();
    }
    Err(not_found())
}

/// What require() and import resolve a specifier to: a real file path, or None for a builtin.
pub(crate) fn resolve_path(specifier: &str, from_dir: &Path, require: bool) -> Result<Option<PathBuf>, String> {
    let bare_name = specifier.strip_prefix("node:").unwrap_or(specifier);
    if specifier.starts_with("node:") || is_builtin(bare_name) {
        return Ok(None);
    }
    let conditions: &[&str] = if require { &["node", "require", "default"] } else { &["node", "import", "default"] };
    if specifier.starts_with("file:") {
        let url = ModuleSpecifier::parse(specifier).map_err(|error| error.to_string())?;
        return url.to_file_path().map(Some).map_err(|_| format!("bad file url {specifier}"));
    }
    if specifier.starts_with('.') || specifier.starts_with('/') {
        let path = from_dir.join(specifier);
        return if require {
            file_or_directory(&path).map(Some).ok_or_else(|| format!("Cannot find module '{specifier}' from {}", from_dir.display()))
        } else {
            Ok(Some(real(path)))
        };
    }
    resolve_bare(specifier, from_dir, conditions).map(Some)
}

pub(crate) fn module_kind_is_esm(path: &Path, code: &str) -> bool {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some("mjs") => return true,
        Some("cjs") => return false,
        _ => {}
    }
    match nearest_package(path.parent().unwrap_or(path)).and_then(|(_, pkg)| pkg.get("type").and_then(|t| t.as_str().map(str::to_owned))) {
        Some(kind) => kind == "module",
        None => code.lines().any(|line| line.starts_with("export ") || line.starts_with("import ") && !line.starts_with("import(")),
    }
}

/// Export names a CommonJS file assigns in plain sight: exports.x =, module.exports.x =, defineProperty(exports, "x").
fn cjs_names(code: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut push = |name: &str| {
        let ok = !name.is_empty() && name != "default" && !name.starts_with(|c: char| c.is_ascii_digit()) && name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$');
        if ok && !found.iter().any(|known| known == name) {
            found.push(name.to_owned());
        }
    };
    for marker in ["exports.", "Object.defineProperty(exports, \"", "Object.defineProperty(exports, '"] {
        for (at, _) in code.match_indices(marker) {
            let rest = &code[at + marker.len()..];
            if marker.ends_with('.') {
                let end = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).unwrap_or(rest.len());
                let after = rest[end..].trim_start();
                if after.starts_with('=') && !after.starts_with("==") {
                    push(&rest[..end]);
                }
            } else if let Some(end) = rest.find(['"', '\'']) {
                push(&rest[..end]);
            }
        }
    }
    found
}

fn cjs_wrapper(path: &Path, code: &str) -> String {
    let quoted = serde_json::to_string(&path.to_string_lossy()).unwrap_or_default();
    let mut source = format!("import {{ load }} from \"ktest:cjs\";\nconst m = load({quoted});\nexport default m;\n");
    for (index, name) in cjs_names(code).iter().enumerate() {
        source.push_str(&format!("const __k{index} = m?.[{}];\nexport {{ __k{index} as {name} }};\n", serde_json::to_string(name).unwrap_or_default()));
    }
    source
}

pub(crate) struct TestLoader;

impl ModuleLoader for TestLoader {
    fn resolve(&self, specifier: &str, referrer: &str, _kind: ResolutionKind) -> Result<ModuleSpecifier, JsErrorBox> {
        let parse = |text: &str| ModuleSpecifier::parse(text).map_err(JsErrorBox::from_err);
        if let Some(name) = specifier.strip_prefix("knode:") {
            return parse(&format!("node:{name}"));
        }
        if specifier.starts_with("ktest:") {
            return parse(specifier);
        }
        let name = specifier.strip_prefix("node:").unwrap_or(specifier);
        if specifier.starts_with("node:") || is_builtin(name) {
            return parse(&if shim(name).is_some() { format!("ktest:{name}") } else { format!("node:{name}") });
        }
        let from_dir = ModuleSpecifier::parse(referrer)
            .ok()
            .and_then(|url| url.to_file_path().ok())
            .and_then(|path| path.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        let path = resolve_path(specifier, &from_dir, false).map_err(JsErrorBox::generic)?;
        match path {
            Some(path) => ModuleSpecifier::from_file_path(&path).map_err(|_| JsErrorBox::generic(format!("bad path {}", path.display()))),
            None => deno_core::resolve_import(specifier, referrer).map_err(JsErrorBox::from_err),
        }
    }

    fn load(&self, specifier: &ModuleSpecifier, _referrer: Option<&ModuleLoadReferrer>, options: ModuleLoadOptions) -> ModuleLoadResponse {
        let loaded = (|| {
            if specifier.scheme() == "ktest" {
                let source = shim(specifier.path()).ok_or_else(|| JsErrorBox::generic(format!("unknown {specifier}")))?;
                return Ok(ModuleSource::new(ModuleType::JavaScript, ModuleSourceCode::String(source.to_owned().into()), specifier, None));
            }
            if specifier.scheme() != "file" {
                return Err(JsErrorBox::generic(format!("cannot import {specifier} in the test heap")));
            }
            let path = specifier.to_file_path().map_err(|_| JsErrorBox::generic(format!("bad file url {specifier}")))?;
            let code = std::fs::read_to_string(&path).map_err(|error| JsErrorBox::generic(format!("{}: {error}", path.display())))?;
            if path.extension().is_some_and(|ext| ext == "json") {
                if matches!(options.requested_module_type, RequestedModuleType::Json) {
                    return Ok(ModuleSource::new(ModuleType::Json, ModuleSourceCode::String(code.into()), specifier, None));
                }
                let wrapped = format!("export default JSON.parse({});", serde_json::to_string(&code).unwrap_or_default());
                return Ok(ModuleSource::new(ModuleType::JavaScript, ModuleSourceCode::String(wrapped.into()), specifier, None));
            }
            let code = if module_kind_is_esm(&path, &code) { code } else { cjs_wrapper(&path, &code) };
            Ok(ModuleSource::new(ModuleType::JavaScript, ModuleSourceCode::String(code.into()), specifier, None))
        })();
        ModuleLoadResponse::Sync(loaded)
    }
}

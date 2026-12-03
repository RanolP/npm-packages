//! --modules: a read-only directory of npm packages the actor can require, import and dlopen. The loader resolves
//! bare imports to ESM wrappers around a CommonJS require that runs in the isolate (js/modules.js); the ops here
//! are the only host file access that loader has, and each checks the path lies inside the module roots.
use crate::external::External;
use deno_core::{
    ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleSource, ModuleSourceCode, ModuleSpecifier,
    ModuleType, OpState, ResolutionKind, extension, op2, v8,
};
use deno_error::JsErrorBox;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// Bare package names the bundle imports, found by scanning for `from "x"`, `import "x"` and `import("x")`.
pub(crate) fn bare_imports(bundle: &str) -> Vec<String> {
    let bytes = bundle.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bundle[at..];
        let keyword = if rest.starts_with("from") { 4 } else if rest.starts_with("import") { 6 } else { 0 };
        let boundary = at == 0 || !(bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'_' || bytes[at - 1] == b'$' || bytes[at - 1] == b'.');
        if keyword > 0 && boundary {
            let mut cursor = at + keyword;
            while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\n' || bytes[cursor] == b'\t' || bytes[cursor] == b'(') {
                cursor += 1;
            }
            if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
                let quote = bytes[cursor];
                if let Some(length) = bytes[cursor + 1..].iter().position(|byte| *byte == quote) {
                    let name = &bundle[cursor + 1..cursor + 1 + length];
                    let bare = !name.is_empty() && !name.starts_with('.') && !name.starts_with('/') && !name.contains(':') && !name.contains('\n');
                    if bare && !found.iter().any(|known| known == name) {
                        found.push(name.to_owned());
                    }
                }
            }
            at += keyword;
        } else {
            at += 1;
        }
    }
    found
}

/// The package a bare specifier names: "@scope/name/sub" and "name/sub" both give their package directory name.
pub(crate) fn package_of(specifier: &str) -> &str {
    let segments = if specifier.starts_with('@') { 2 } else { 1 };
    match specifier.match_indices('/').nth(segments - 1) {
        Some((end, _)) => &specifier[..end],
        None => specifier,
    }
}

const SCHEME: &str = "katsudou-mod:///";

pub(crate) struct KatsudouLoader {
    /// Source of every synthesized wrapper, by specifier; filled by Isolate::load before the bundle is loaded.
    pub(crate) wrappers: Rc<RefCell<HashMap<String, String>>>,
}

impl ModuleLoader for KatsudouLoader {
    fn resolve(&self, specifier: &str, referrer: &str, _kind: ResolutionKind) -> Result<ModuleSpecifier, JsErrorBox> {
        let wrapped = format!("{SCHEME}{specifier}");
        if self.wrappers.borrow().contains_key(&wrapped) {
            return ModuleSpecifier::parse(&wrapped).map_err(JsErrorBox::from_err);
        }
        deno_core::resolve_import(specifier, referrer).map_err(JsErrorBox::from_err)
    }

    fn load(&self, specifier: &ModuleSpecifier, _referrer: Option<&ModuleLoadReferrer>, _options: ModuleLoadOptions) -> ModuleLoadResponse {
        let source = self.wrappers.borrow().get(specifier.as_str()).cloned();
        ModuleLoadResponse::Sync(match source {
            Some(code) => Ok(ModuleSource::new(ModuleType::JavaScript, ModuleSourceCode::String(code.into()), specifier, None)),
            None => Err(JsErrorBox::generic(format!(
                "cannot import {specifier}: bare imports resolve only to packages under --modules, and node:* builtins"
            ))),
        })
    }
}

/// ESM wrapper over the CommonJS exports of `name`: a default export plus one named export per own key.
pub(crate) fn wrapper_source(name: &str, keys: &[String]) -> String {
    let quoted = serde_json::to_string(name).unwrap_or_default();
    let mut source = format!("const m = globalThis.__kModules.exports[{quoted}];\nexport default m;\n");
    let valid = |key: &str| key != "default" && !key.is_empty() && key.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$') && !key.starts_with(|c: char| c.is_ascii_digit());
    for (index, key) in keys.iter().filter(|key| valid(key)).enumerate() {
        source.push_str(&format!("const __k{index} = m[{}];\nexport {{ __k{index} as {key} }};\n", serde_json::to_string(key).unwrap_or_default()));
    }
    source
}

pub(crate) fn wrapper_specifier(name: &str) -> String {
    format!("{SCHEME}{name}")
}

#[op2]
#[string]
fn op_k_mod_root(state: &mut OpState) -> Option<String> {
    state.borrow::<External>().modules.as_ref().map(|dir| dir.to_string_lossy().into_owned())
}

/// 0: missing or outside the module roots, 1: file, 2: directory.
#[op2(fast)]
#[smi]
fn op_k_mod_stat(state: &mut OpState, #[string] path: &str) -> i32 {
    match state.borrow::<External>().module_path(path).and_then(|real| real.metadata().ok()) {
        Some(meta) if meta.is_dir() => 2,
        Some(_) => 1,
        None => 0,
    }
}

#[op2]
#[string]
fn op_k_mod_read(state: &mut OpState, #[string] path: &str) -> Result<String, JsErrorBox> {
    let real = state.borrow::<External>().module_path(path).ok_or_else(|| JsErrorBox::generic(format!("{path} is outside --modules")))?;
    std::fs::read_to_string(&real).map_err(|error| JsErrorBox::generic(format!("{path}: {error}")))
}

#[op2]
#[string]
fn op_k_mod_realpath(state: &mut OpState, #[string] path: &str) -> Option<String> {
    state.borrow::<External>().module_path(path).map(|real| real.to_string_lossy().into_owned())
}

#[op2(reentrant)]
fn op_k_napi_open<'scope>(
    scope: &mut v8::PinScope<'scope, '_>,
    isolate: &mut v8::Isolate,
    op_state: Rc<RefCell<OpState>>,
    #[string] path: &str,
    global: v8::Local<'scope, v8::Object>,
    create_buffer: v8::Local<'scope, v8::Function>,
    report_error: v8::Local<'scope, v8::Function>,
) -> Result<v8::Local<'scope, v8::Value>, JsErrorBox> {
    let real = op_state
        .borrow()
        .borrow::<External>()
        .module_path(path)
        .ok_or_else(|| JsErrorBox::generic(format!("cannot load native addon {path}: outside --modules")))?;
    crate::napi::open_addon(scope, isolate, op_state, &real.to_string_lossy(), global, create_buffer, report_error)
        .map_err(|error| JsErrorBox::generic(error.to_string()))
}

extension!(katsudou_modules, ops = [op_k_mod_root, op_k_mod_stat, op_k_mod_read, op_k_mod_realpath, op_k_napi_open]);

pub(crate) fn extension() -> deno_core::Extension {
    katsudou_modules::init()
}

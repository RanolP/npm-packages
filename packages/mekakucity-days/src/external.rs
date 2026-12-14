//! Host-side configuration for the external ops: native addons (--modules), child processes (--path-allow)
//! and the per-actor scratch directory. Placed in the isolate's OpState by Isolate::load.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

#[derive(Clone, Default)]
pub(crate) struct External {
    /// Canonical roots under which module sources and .node files may be read; empty without --modules.
    pub(crate) module_roots: Vec<PathBuf>,
    /// The --modules directory itself (the resolver's last-resort node_modules).
    pub(crate) modules: Option<PathBuf>,
    /// Directories child processes may be started from (--path-allow); also the child's PATH.
    pub(crate) path_allow: Vec<PathBuf>,
    /// Host directory mounted at /scratch in the actor fs.
    pub(crate) scratch: Option<PathBuf>,
}

impl External {
    pub(crate) fn new(modules: Option<&Path>, path_allow: &[PathBuf], scratch: Option<PathBuf>) -> Self {
        let mut roots = Vec::new();
        let mut canonical_modules = None;
        if let Some(dir) = modules {
            if let Ok(canonical) = dir.canonicalize() {
                roots.push(canonical.clone());
                // A pnpm node_modules is a directory of symlinks into the sibling virtual store; the targets and
                // their dependencies are part of the module tree, so the store (.pnpm) or the link target is a root.
                let mut targets = Vec::new();
                if let Ok(entries) = std::fs::read_dir(&canonical) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if entry.file_name().to_string_lossy().starts_with('@') {
                            if let Ok(inner) = std::fs::read_dir(&path) {
                                targets.extend(inner.flatten().map(|inner| inner.path()));
                            }
                        } else {
                            targets.push(path);
                        }
                    }
                }
                for target in targets {
                    let Ok(real) = target.canonicalize() else { continue };
                    let mut store = PathBuf::new();
                    let mut found = false;
                    for component in real.components() {
                        store.push(component);
                        if component.as_os_str() == ".pnpm" {
                            found = true;
                            break;
                        }
                    }
                    roots.push(if found { store } else { real });
                }
                canonical_modules = Some(canonical);
            }
        }
        roots.sort();
        roots.dedup();
        let path_allow = path_allow.iter().filter_map(|dir| dir.canonicalize().ok()).collect();
        Self { module_roots: roots, modules: canonical_modules, path_allow, scratch }
    }

    /// The canonical form of `path` when it lies inside a module root.
    pub(crate) fn module_path(&self, path: &str) -> Option<PathBuf> {
        let real = Path::new(path).canonicalize().ok()?;
        self.module_roots.iter().any(|root| real.starts_with(root)).then_some(real)
    }

    /// The environment of a child: the app's --env map, the app-supplied `extra`, and a PATH made of --path-allow.
    /// Nothing is inherited from the host process.
    pub(crate) fn child_env(&self, base: &HashMap<String, String>, extra: BTreeMap<String, String>) -> BTreeMap<String, String> {
        let mut env: BTreeMap<String, String> = base.iter().map(|(key, value)| (key.clone(), value.clone())).collect();
        env.extend(extra);
        let path = std::env::join_paths(&self.path_allow).map(|joined| joined.to_string_lossy().into_owned()).unwrap_or_default();
        env.insert("PATH".to_owned(), path);
        env
    }

    /// Finds the executable for `file`: a bare name is searched in --path-allow; a path must sit in an allowed directory.
    pub(crate) fn resolve_command(&self, file: &str) -> Result<PathBuf, String> {
        let is_executable = |path: &Path| {
            use std::os::unix::fs::PermissionsExt;
            path.metadata().map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0).unwrap_or(false)
        };
        if file.contains('/') {
            let path = PathBuf::from(file);
            let allowed = path
                .parent()
                .and_then(|parent| parent.canonicalize().ok())
                .is_some_and(|parent| self.path_allow.contains(&parent));
            if !allowed {
                return Err(format!("child_process: {file} is not in a --path-allow directory"));
            }
            return if is_executable(&path) { Ok(path) } else { Err(format!("child_process: {file} is not an executable file")) };
        }
        self.path_allow
            .iter()
            .map(|dir| dir.join(file))
            .find(|candidate| is_executable(candidate))
            .ok_or_else(|| format!("child_process: command {file} not found in --path-allow"))
    }
}

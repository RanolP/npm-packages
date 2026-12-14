//! Host-side configuration for the external ops: npm modules and native addons (--modules) and the per-actor
//! scratch directory. Placed in the isolate's OpState by Isolate::load.
use std::path::{Path, PathBuf};

#[derive(Clone, Default)]
pub(crate) struct External {
    /// Canonical roots under which module sources and .node files may be read; empty without --modules.
    pub(crate) module_roots: Vec<PathBuf>,
    /// The --modules directory itself (the resolver's last-resort node_modules).
    pub(crate) modules: Option<PathBuf>,
    /// Host directory mounted at /scratch in the actor fs.
    pub(crate) scratch: Option<PathBuf>,
}

impl External {
    pub(crate) fn new(modules: Option<&Path>, scratch: Option<PathBuf>) -> Self {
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
        Self { module_roots: roots, modules: canonical_modules, scratch }
    }

    /// The canonical form of `path` when it lies inside a module root.
    pub(crate) fn module_path(&self, path: &str) -> Option<PathBuf> {
        let real = Path::new(path).canonicalize().ok()?;
        self.module_roots.iter().any(|root| real.starts_with(root)).then_some(real)
    }

}

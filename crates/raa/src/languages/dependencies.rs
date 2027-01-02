use super::{Adapter, glob};
use crate::config::DependencyPolicy;
use anyhow::{Context, Result, ensure};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Default)]
pub struct Manifest {
    pub name: Option<String>,
    pub dependencies: Vec<Dependency>,
    pub workspace: Option<Vec<Dependency>>,
    pub members: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Dependency {
    pub name: String,
    pub alias: Option<String>,
    pub local: Option<String>,
    pub workspace: bool,
}

impl Dependency {
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            ..Self::default()
        }
    }
}

fn directory(file: &str) -> &Path {
    Path::new(file).parent().unwrap_or(Path::new(""))
}

fn local_dir(file: &str, local: &str) -> Option<PathBuf> {
    let mut path = directory(file).to_owned();
    for part in Path::new(local).components() {
        match part {
            Component::CurDir => (),
            Component::Normal(component) => path.push(component),
            Component::ParentDir if path.pop() => (),
            _ => return None,
        }
    }
    Some(path)
}

pub fn check_dependencies(
    policy: &DependencyPolicy,
    adapter: &Adapter,
    parsed: &BTreeMap<String, Manifest>,
) -> Result<String> {
    if matches!(policy, DependencyPolicy::AllowAll) {
        return Ok("No dependency restrictions configured".into());
    }
    let parser = adapter.manifests.with_context(|| {
        format!(
            "Cannot enforce dependency policy: adapter {} does not declare a dependency parser",
            adapter.id
        )
    })?;
    let norm = |name: &str| parser.normalize(name);
    let mut packages = BTreeMap::<_, BTreeSet<String>>::new();
    for (file, manifest) in parsed {
        if let Some(name) = &manifest.name {
            packages
                .entry(directory(file))
                .or_default()
                .insert(norm(name));
        }
    }
    let local = |file: &str, dep: &Dependency| {
        dep.local
            .as_ref()
            .and_then(|dir| local_dir(file, dir))
            .and_then(|dir| packages.get(dir.as_path()))
            .is_some_and(|names| names.contains(&norm(&dep.name)))
    };
    let mut inherited = BTreeMap::new();
    let mut workspaces = BTreeMap::new();
    for (file, manifest) in parsed {
        let root = directory(file);
        if let Some(deps) = &manifest.workspace {
            inherited.insert(
                root,
                deps.iter()
                    .filter(|dep| local(file, dep))
                    .map(|dep| norm(dep.alias.as_ref().unwrap_or(&dep.name)))
                    .collect::<BTreeSet<_>>(),
            );
        }
        if manifest.members.is_empty() {
            continue;
        }
        let mut members = BTreeSet::new();
        for raw in &manifest.members {
            let pattern = raw.strip_prefix('!').unwrap_or(raw);
            let pattern = pattern
                .strip_prefix("./")
                .unwrap_or(pattern)
                .trim_end_matches('/');
            if pattern.is_empty() {
                continue;
            }
            let matcher = glob(pattern)?;
            for dir in packages.keys() {
                if dir
                    .strip_prefix(root)
                    .is_ok_and(|path| matcher.is_match(path))
                {
                    if raw.starts_with('!') {
                        members.remove(dir);
                    } else {
                        members.insert(*dir);
                    }
                }
            }
        }
        let names: BTreeSet<_> = members
            .iter()
            .flat_map(|dir| &packages[dir])
            .cloned()
            .collect();
        workspaces.insert(root, (members, names));
    }
    let mut violations = Vec::new();
    for (file, manifest) in parsed {
        let dir = directory(file);
        let parent = dir.ancestors().find_map(|path| inherited.get(path));
        let members = dir.ancestors().find_map(|path| {
            workspaces
                .get(path)
                .filter(|(dirs, _)| dir == path || dirs.contains(dir))
        });
        for (dep, inherit) in manifest
            .workspace
            .iter()
            .flatten()
            .map(|dep| (dep, false))
            .chain(manifest.dependencies.iter().map(|dep| (dep, dep.workspace)))
        {
            let name = norm(&dep.name);
            if local(file, dep)
                || (inherit
                    && (parent.is_some_and(|deps| {
                        deps.contains(&norm(dep.alias.as_ref().unwrap_or(&dep.name)))
                    }) || members.is_some_and(|(_, names)| names.contains(&name))))
            {
                continue;
            }
            let matches = |list: &[String]| list.iter().any(|item| norm(item) == name);
            match policy {
                DependencyPolicy::Deny(list) if matches(list) => {
                    violations.push(format!("{file}: prohibited dependency {}", dep.name))
                }
                DependencyPolicy::Deny(_) | DependencyPolicy::AllowAll => (),
                DependencyPolicy::Allow(list) if matches(list) => (),
                _ => violations.push(format!(
                    "{file}: external dependency not allowed: {}",
                    dep.name
                )),
            }
        }
    }
    ensure!(violations.is_empty(), "{}", violations.join("\n"));
    Ok(format!("Checked {} manifests", parsed.len()))
}

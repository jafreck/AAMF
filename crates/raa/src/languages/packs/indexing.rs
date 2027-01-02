use super::{Adapter, manifests::project_xml, words};
use crate::{config::Spec, languages::sources};
use anyhow::{Context, Result, bail, ensure};
use lore::ScipIndexerSpec;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

impl Adapter {
    pub fn exclusions(&self, root: &Path) -> Result<Vec<String>> {
        let pom = root.join("pom.xml");
        if self.java_home && pom.try_exists()? && pom.symlink_metadata()?.is_file() {
            return Ok(words(
                "*.sbt project/** *.gradle *.gradle.kts gradlew gradlew.bat gradle/** build.sc .bsp/** mill/**",
            ));
        }
        Ok(Vec::new())
    }
}

fn jvm_profiles(root: &Path, mirror: &Path, files: &[String]) -> Result<()> {
    let pom = root.join("pom.xml");
    if !pom.try_exists()? {
        return Ok(());
    }
    ensure!(pom.symlink_metadata()?.is_file(), "invalid Maven project");
    let project = project_xml(&fs::read_to_string(pom)?, false)?;
    let mut ids = Vec::new();
    for profile in project.profiles {
        if !profile.id.is_empty()
            && profile.modules.iter().any(|module| {
                let module = module.trim_end_matches('/');
                !module.contains("${")
                    && crate::domain::valid_path(module)
                    && files.iter().any(|f| Path::new(f).starts_with(module))
            })
        {
            ensure!(
                !profile.id.contains(['\n', '\r']),
                "invalid Maven profile ID"
            );
            ids.push(profile.id);
        }
    }
    if ids.is_empty() {
        return Ok(());
    }
    let dir = mirror.join(".mvn");
    fs::create_dir_all(&dir)?;
    ensure!(
        dir.symlink_metadata()?.is_dir(),
        "invalid Maven configuration directory"
    );
    let config = dir.join("maven.config");
    let line = format!("-P{}", ids.join(","));
    let prior = if config.try_exists()? {
        ensure!(
            config.symlink_metadata()?.is_file(),
            "invalid Maven configuration"
        );
        fs::read_to_string(&config)?
    } else {
        String::new()
    };
    if !prior.lines().any(|entry| entry.trim() == line) {
        let prior = prior.trim_end();
        let sep = if prior.is_empty() { "" } else { "\n" };
        fs::write(config, format!("{prior}{sep}{line}\n"))?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Entry {
    directory: PathBuf,
    file: PathBuf,
    command: Option<String>,
    arguments: Option<Vec<String>>,
}

#[derive(Serialize)]
struct Command {
    directory: PathBuf,
    file: PathBuf,
    arguments: Vec<String>,
}

fn relocate(arg: &str, source: &Path, mirror: &Path) -> Result<String> {
    let Some(index) = arg.find(source.to_str().context("non-UTF-8 source path")?) else {
        return Ok(arg.to_owned());
    };
    let Ok(local) = Path::new(&arg[index..]).strip_prefix(source) else {
        return Ok(arg.to_owned());
    };
    Ok(format!(
        "{}{}",
        &arg[..index],
        mirror
            .join(local)
            .to_str()
            .context("non-UTF-8 mirror path")?
    ))
}

fn commands(db: &Path, selected: &BTreeSet<PathBuf>) -> Result<Vec<Command>> {
    let entries: Vec<Entry> = serde_json::from_reader(fs::File::open(db)?)?;
    let mut matching = Vec::new();
    for entry in entries {
        let args = entry
            .arguments
            .or_else(|| entry.command.as_deref().and_then(shlex::split))
            .context("missing compilation command")?;
        ensure!(!args.is_empty(), "empty compilation command");
        let directory = db
            .parent()
            .context("missing compilation directory")?
            .join(entry.directory)
            .canonicalize()?;
        let file = directory.join(entry.file).canonicalize()?;
        ensure!(
            directory.is_dir() && file.is_file(),
            "invalid compilation paths"
        );
        if !selected.contains(&file) {
            continue;
        }
        for arg in &args {
            if let Some(path) = arg.strip_prefix('@').filter(|path| !path.is_empty()) {
                ensure!(
                    directory.join(path).is_file(),
                    "missing response file: {path}"
                );
            }
        }
        matching.push(Command {
            directory,
            file,
            arguments: args,
        });
    }
    ensure!(!matching.is_empty(), "no matching compilation commands");
    Ok(matching)
}

fn compilation_database(
    root: &Path,
    files: &[String],
    name: &str,
    mirror: Option<&Path>,
) -> Result<()> {
    let selected = files
        .iter()
        .map(|f| root.join(f).canonicalize())
        .collect::<std::io::Result<BTreeSet<_>>>()?;
    let mut errors = Vec::new();
    for subdir in ["", "build", "builddir"] {
        let db = root.join(subdir).join(name);
        if !db.try_exists()? {
            continue;
        }
        let mut rows = match commands(&db, &selected) {
            Ok(commands) => commands,
            Err(error) => {
                errors.push(format!("{}: {error}", db.display()));
                continue;
            }
        };
        if let Some(mirror) = mirror {
            for entry in &mut rows {
                entry.file = mirror.join(entry.file.strip_prefix(root)?);
                entry.directory = entry
                    .directory
                    .strip_prefix(root)
                    .map_or_else(|_| mirror.to_owned(), |dir| mirror.join(dir));
                fs::create_dir_all(&entry.directory)?;
                for arg in &mut entry.arguments {
                    *arg = relocate(arg, root, mirror)?;
                }
            }
            serde_json::to_writer(fs::File::create_new(mirror.join(name))?, &rows)?;
        }
        return Ok(());
    }
    bail!("SCIP requires a usable {name}: {}", errors.join("; "))
}

pub fn prepare_index(
    spec: &Spec,
    files: &[String],
    indexers: &[ScipIndexerSpec],
    mirror: Option<&Path>,
) -> Result<()> {
    let root = &spec.source.path;
    let mut db = None;
    let mut jvm = false;
    for adapter in sources(spec)? {
        for indexer in indexers
            .iter()
            .filter(|indexer| indexer.languages.contains(&adapter.id))
        {
            if adapter.compdb.is_some()
                && (indexer.requires_compdb
                    || indexer.args.iter().any(|arg| arg.contains("{compdb}")))
            {
                db = adapter.compdb;
            }
            jvm |= adapter.java_home;
        }
    }
    if let Some(name) = db {
        compilation_database(root, files, name, mirror)?;
    }
    if jvm
        && spec.source.indexing.indexers.is_empty()
        && let Some(mirror) = mirror
    {
        jvm_profiles(root, mirror, files)?;
    }
    Ok(())
}

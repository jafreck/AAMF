use super::{Repository, present};
use crate::config::Spec;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, ErrorCode, OpenFlags};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub struct Locks {
    _repository: Connection,
    _session: Connection,
    _run: Connection,
}

fn lock_directory() -> Result<PathBuf> {
    let home = std::env::home_dir().context("No home directory for Git workspace locks")?;
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA")
        .map(|path| PathBuf::from(path).join("raa"))
        .unwrap_or_else(|| home.join(".raa"));
    #[cfg(not(windows))]
    let base = home.join(".raa");
    let path = base.join("locks");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(&path)?;
    let metadata = path.symlink_metadata()?;
    ensure!(
        metadata.is_dir(),
        "Invalid lock directory: {}",
        path.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            metadata.mode() & 0o077 == 0
                && metadata.uid() == tempfile::tempfile_in(&path)?.metadata()?.uid(),
            "Workspace lock directory must be private: {}",
            path.display()
        );
    }
    Ok(path)
}

fn validate(path: &Path) -> Result<()> {
    let info = path.symlink_metadata()?;
    ensure!(
        info.is_file() && info.len() == 0,
        "Invalid workspace lock: {}",
        path.display()
    );
    #[cfg(unix)]
    ensure!(
        std::os::unix::fs::MetadataExt::nlink(&info) == 1,
        "Hardlinked workspace lock: {}",
        path.display()
    );
    Ok(())
}

fn exclusive(path: &Path) -> Result<Connection> {
    if present(path)? {
        validate(path)?;
    }
    let db =
        Connection::open_with_flags(path, OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(Duration::ZERO)?;
    db.execute_batch("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE")
        .with_context(|| format!("Workspace locked: {}", path.display()))?;
    validate(path)?;
    Ok(db)
}

pub fn session_locked(spec: &Spec) -> Result<bool> {
    let path = spec.state_dir.join("session.lock");
    if !present(&path)? {
        return Ok(false);
    }
    validate(&path)?;
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::ZERO)?;
    match db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
        row.get::<_, i64>(0)
    }) {
        Ok(_) => Ok(false),
        Err(err) if err.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => Ok(true),
        Err(err) => Err(err.into()),
    }
}

impl Locks {
    pub fn acquire(spec: &Spec) -> Result<Self> {
        fs::create_dir_all(&spec.state_dir)?;
        let run = exclusive(&spec.state_dir.join("run.lock"))?;
        let session = exclusive(&spec.state_dir.join("session.lock"))?;
        fs::create_dir_all(&spec.target.path)?;
        let common = Repository::new(&spec.target.path.canonicalize()?).common()?;
        let key = common.to_str().context("non-UTF-8 Git common directory")?;
        #[cfg(windows)]
        let key = key.trim_start_matches(r"\\?\");
        let digest = Sha256::digest(key.as_bytes());
        let repository = exclusive(&lock_directory()?.join(format!("{digest:x}.lock")))?;
        Ok(Self {
            _repository: repository,
            _session: session,
            _run: run,
        })
    }
}

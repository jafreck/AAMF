use crate::config::Spec;
use anyhow::{Context, Result, anyhow, ensure};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

mod attempts;
mod guidance;
mod plan;
mod revisions;

pub use guidance::{add_guidance, toggle};
pub use plan::apply_plan;
pub use revisions::refs;

const SCHEMA: &str = include_str!("../../../src/state/sql/schema.sql");
const VERSION: i64 = 303;
const INCOMPATIBLE: &str =
    "Incompatible run.db; finish or export with the original binary or choose a clean stateDir";

#[derive(Clone)]
pub struct Store {
    pub run_id: String,
    pub session: String,
    path: PathBuf,
    writer: Arc<Mutex<Connection>>,
}

fn now() -> Result<i64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn open(path: &Path, flags: OpenFlags) -> Result<Connection> {
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .with_context(|| format!("Opening {}", path.display()))?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(db)
}

fn version(db: &Connection) -> Result<i64> {
    Ok(db.pragma_query_value(None, "user_version", |row| row.get(0))?)
}

fn layout(db: &Connection) -> Result<Vec<String>> {
    Ok(db
        .prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

pub fn validate(db: &Connection) -> Result<()> {
    static EXPECTED: OnceLock<Result<Vec<String>>> = OnceLock::new();
    let actual = version(db)?;
    ensure!(
        actual == VERSION,
        "{INCOMPATIBLE} (version {actual}, expected {VERSION})"
    );
    let expected = EXPECTED
        .get_or_init(|| {
            let template = Connection::open_in_memory()?;
            template.execute_batch(SCHEMA)?;
            layout(&template)
        })
        .as_ref()
        .map_err(|err| anyhow!("Invalid embedded ledger schema: {err}"))?;
    ensure!(
        &layout(db)? == expected,
        "{INCOMPATIBLE} (schema layout mismatch)"
    );
    let check: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
    ensure!(
        check == "ok" && !db.prepare("PRAGMA foreign_key_check")?.exists([])?,
        "Corrupt run.db; restore a known good backup"
    );
    Ok(())
}

fn existing(db: &Connection, spec: &Spec) -> Result<String> {
    validate(db)?;
    let (count, id, identity): (i64, Option<String>, Option<String>) = db.query_row(
        "SELECT count(*), min(id), min(identity) FROM runs",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    ensure!(count == 1, "Expected exactly one run in run.db");
    ensure!(
        identity == Some(spec.identity()),
        "Run identity changed; choose a clean stateDir"
    );
    id.context("Missing run ID")
}

pub fn reader(spec: &Spec) -> Result<Connection> {
    let db = open(&spec.database(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    existing(&db, spec)?;
    Ok(db)
}

pub(crate) fn has_run(spec: &Spec) -> Result<bool> {
    if !spec.database().try_exists()? {
        return Ok(false);
    }
    let db = open(&spec.database(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if version(&db)? == 0 && !db.prepare("SELECT 1 FROM sqlite_schema")?.exists([])? {
        let app: i64 = db.pragma_query_value(None, "application_id", |r| r.get(0))?;
        ensure!(app == 0, "{INCOMPATIBLE}");
        return Ok(false);
    }
    existing(&db, spec)?;
    Ok(true)
}

pub(crate) fn resting(db: &Connection) -> Result<(String, Option<String>)> {
    Ok(db.query_row("SELECT status, error FROM runs", [], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })?)
}

pub(crate) fn binding(db: &Connection) -> Result<Option<(String, String)>> {
    let (fingerprint, manifest): (Option<String>, Option<String>) = db.query_row(
        "SELECT source_fingerprint,source_manifest FROM runs",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    ensure!(
        fingerprint.is_some() == manifest.is_some(),
        "Incomplete source binding"
    );
    Ok(fingerprint.zip(manifest))
}

pub(crate) fn record_export(
    spec: &Spec,
    destination: &str,
    oid: &str,
    detail: &Value,
) -> Result<()> {
    let (mut db, run) = writer(spec, false)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let time = now()?;
    let changed = tx.execute(
        "UPDATE runs SET revision=revision+1,updated_at=? WHERE id=? AND identity=?",
        params![time, run, spec.identity()],
    )?;
    ensure!(changed == 1, "Run changed during export");
    tx.execute(
        "INSERT INTO events(kind,target,to_commit,detail_json,created_at) VALUES('export',?,?,?,?)",
        params![destination, oid, detail.to_string(), time],
    )?;
    tx.commit()?;
    Ok(())
}

fn writer(spec: &Spec, create: bool) -> Result<(Connection, String)> {
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
    if create {
        for entry in std::fs::read_dir(&spec.state_dir)? {
            let name = entry?.file_name();
            ensure!(
                !matches!(
                    name.to_str(),
                    Some(
                        "live.json"
                            | "lore.db"
                            | "run.db-wal"
                            | "run.db-shm"
                            | "run.db-journal"
                            | "snapshots"
                    )
                ),
                "Occupied stateDir; use resume or choose a clean stateDir"
            );
        }
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let db = open(&spec.database(), flags)?;
    let run_id = if create
        && version(&db)? == 0
        && !db.prepare("SELECT 1 FROM sqlite_schema")?.exists([])?
    {
        let app: i64 = db.pragma_query_value(None, "application_id", |r| r.get(0))?;
        ensure!(app == 0, "{INCOMPATIBLE}");
        Uuid::new_v4().to_string()
    } else {
        let id = existing(&db, spec)?;
        ensure!(!create, "Run exists; use resume");
        id
    };
    let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    ensure!(mode == "wal", "Could not enable WAL for run.db");
    db.pragma_update(None, "synchronous", "NORMAL")?;
    Ok((db, run_id))
}

fn stop_work(db: &Connection, status: &str, time: i64) -> Result<()> {
    db.execute(
        "UPDATE units SET status = ?, updated_at = ? WHERE status IN ('running', 'verifying', 'reviewing')",
        params![status, time],
    )?;
    db.execute(
        "UPDATE tasks SET status = ?, updated_at = ? WHERE status = 'running'",
        params![status, time],
    )?;
    Ok(())
}

impl Store {
    pub fn claim(spec: &Spec, create: bool) -> Result<Self> {
        let (mut db, run_id) = writer(spec, create)?;
        let session = Uuid::new_v4().to_string();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let time = now()?;
        if create {
            tx.execute_batch(SCHEMA)?;
            tx.pragma_update(None, "user_version", VERSION)?;
            tx.execute(
                "INSERT INTO runs(id, name, identity, owner, revision, created_at, updated_at) VALUES(?, ?, ?, ?, 1, ?, ?)",
                params![run_id, spec.name, spec.identity(), session, time, time],
            )?;
        } else {
            tx.execute(
                "UPDATE attempts SET status = 'interrupted', ended_at = ? WHERE status = 'running'",
                [time],
            )?;
            stop_work(&tx, "paused", time)?;
            let claimed = tx.execute(
                "UPDATE runs SET owner = ?, error = NULL, revision = revision + 1, updated_at = ?,
                 status = CASE WHEN status IN ('failed', 'cancelled', 'running') THEN 'paused' ELSE status END
                 WHERE id = ? AND identity = ?",
                params![session, time, run_id, spec.identity()],
            )?;
            ensure!(claimed == 1, "Run identity changed while claiming run.db");
        }
        let detail = json!({
            "runtime": spec.agents.runtime.to_string(),
            "concurrency": spec.agents.concurrency,
            "hasOracle": spec.target.oracle.is_some(),
            "reviewMode": spec.checks.review.to_string()
        });
        tx.execute(
            "INSERT INTO events(session_id, kind, target, detail_json, created_at) VALUES(?, 'session', ?, ?, ?)",
            params![session, spec.name, detail.to_string(), time],
        )?;
        guidance::sync(&tx, &spec.guidance, time)?;
        tx.commit()?;
        Ok(Self {
            run_id,
            session,
            path: spec.database(),
            writer: Arc::new(Mutex::new(db)),
        })
    }

    pub fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let mut db = open(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tx = db.transaction()?;
        ensure!(
            tx.prepare("SELECT 1 FROM runs WHERE id = ?")?
                .exists([&self.run_id])?,
            "Run changed"
        );
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn write<T>(&self, f: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut db = self
            .writer
            .lock()
            .map_err(|_| anyhow!("Ledger writer poisoned"))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE runs SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner = ?",
            params![now()?, self.run_id, self.session],
        )?;
        ensure!(changed == 1, "Stale migration writer session");
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn finish(&self, status: &str, error: Option<&str>) -> Result<()> {
        self.write(|tx| {
            let time = now()?;
            let outcome = match status {
                "cancelled" | "paused" => status,
                _ => "interrupted",
            };
            tx.execute(
                "UPDATE attempts SET status = ?, ended_at = ? WHERE session_id = ? AND status = 'running'",
                params![outcome, time, self.session],
            )?;
            match status {
                "failed" => stop_work(tx, "failed", time)?,
                "paused" | "cancelled" => stop_work(tx, "paused", time)?,
                _ => {}
            }
            tx.execute("UPDATE runs SET owner = NULL, status = ?, error = ?", params![status, error])?;
            Ok(())
        })
    }

    pub fn binding(&self) -> Result<Option<(String, String)>> {
        self.read(binding)
    }

    pub fn bind(&self, fingerprint: &str, manifest: &str) -> Result<()> {
        self.write(|tx| {
            let changed = tx.execute(
                "UPDATE runs SET source_fingerprint = ?1, source_manifest = ?2
                 WHERE (source_fingerprint IS NULL AND source_manifest IS NULL)
                    OR (source_fingerprint = ?1 AND source_manifest = ?2)",
                params![fingerprint, manifest],
            )?;
            ensure!(changed == 1, "Source identity changed");
            Ok(())
        })
    }

    pub fn event(&self, kind: &str, target: &str, detail: &Value) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO events(session_id, kind, target, from_commit, to_commit, archive_ref, detail_json, created_at)
                 VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                params![self.session, kind, target, detail["fromCommit"].as_str(), detail["toCommit"].as_str(),
                    detail["archiveRef"].as_str(), detail.to_string(), now()?],
            )?;
            Ok(())
        })
    }

    pub fn replan_count(&self) -> Result<u32> {
        self.read(|db| {
            Ok(db.query_row(
                "SELECT count(*) FROM events WHERE kind = 'replan'",
                [],
                |r| r.get(0),
            )?)
        })
    }
}

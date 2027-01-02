use crate::{
    config::Spec,
    domain::{SkippedSource, SourceRange},
    state, workspace,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Params, Row};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::HashMap, fs, io::ErrorKind, time::Duration};

macro_rules! sql {
    ($file:literal) => {
        include_str!(concat!(
            "../../../../src/state/sql/read-model/read-",
            $file,
            ".sql"
        ))
    };
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Live {
    pub active: bool,
    pub phase: Option<String>,
    pub detail: Option<String>,
    pub check: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Status {
    run_id: String,
    session: String,
    phase: String,
    detail: Option<String>,
    check: Option<String>,
    #[serde(rename = "started")]
    _started: i64,
    #[serde(rename = "updated")]
    _updated: i64,
    #[serde(rename = "pid")]
    _pid: u32,
}

fn live(spec: &Spec, run: &Run) -> Result<Live> {
    let mut live = Live {
        active: workspace::session_locked(spec)?,
        ..Live::default()
    };
    if !live.active || run.owner.is_none() {
        return Ok(live);
    }
    let bytes = match fs::read(spec.state_dir.join("live.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(live),
        Err(e) => return Err(e.into()),
    };
    if let Ok(status) = serde_json::from_slice::<Status>(&bytes)
        && status.run_id == run.id
        && Some(status.session) == run.owner
        && matches!(
            status.phase.as_str(),
            "starting"
                | "indexing"
                | "planning"
                | "scaffolding"
                | "executing"
                | "finalizing"
                | "recovery"
                | "finishing"
        )
        && matches!(
            status.check.as_deref(),
            None | Some("build" | "test" | "lint" | "format" | "oracle" | "dependencies")
        )
    {
        live.phase = Some(status.phase);
        live.detail = status.detail;
        live.check = status.check;
    }
    Ok(live)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Run {
    pub id: String,
    pub name: String,
    identity: String,
    owner: Option<String>,
    pub revision: i64,
    pub status: String,
    pub head_commit: Option<String>,
    head_tree: Option<String>,
    pub source_fingerprint: Option<String>,
    pub architecture: Option<String>,
    pub skipped_sources: Vec<SkippedSource>,
    pub error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Run {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            name: row.get("name")?,
            identity: row.get("identity")?,
            owner: row.get("owner")?,
            revision: row.get("revision")?,
            status: row.get("status")?,
            head_commit: row.get("head_commit")?,
            head_tree: row.get("head_tree")?,
            source_fingerprint: row.get("source_fingerprint")?,
            architecture: row.get("architecture")?,
            skipped_sources: decode(row, "skipped_sources_json")?,
            error: row.get("error")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }

    pub fn marker(&self) -> Value {
        json!({"runId": self.id, "revision": self.revision})
    }
}

fn decode<T: DeserializeOwned + Default>(row: &Row<'_>, column: &str) -> rusqlite::Result<T> {
    let index = row.as_ref().column_index(column)?;
    let Some(text) = row.get::<_, Option<String>>(index)? else {
        return Ok(T::default());
    };
    serde_json::from_str(&text).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
    })
}

pub(super) struct Observation<T> {
    pub availability: &'static str,
    pub live: Live,
    pub data: Option<T>,
}

impl<T> Observation<T> {
    fn missing(availability: &'static str) -> Self {
        Self {
            availability,
            live: Live::default(),
            data: None,
        }
    }
    fn required(self, spec: &Spec) -> Result<T> {
        self.data.with_context(|| {
            format!(
                "Run ledger is {}: {}",
                self.availability,
                spec.database().display()
            )
        })
    }
}

fn query<T>(
    spec: &Spec,
    with_live: bool,
    read: impl FnOnce(&Connection, &Run) -> Result<T>,
) -> Result<Observation<T>> {
    let file = spec.database();
    if !file.try_exists()? {
        return Ok(Observation::missing("absent"));
    }
    let mut db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::from_secs(5))?;
    let tx = db.transaction()?;
    let version: i64 = tx.query_row(sql!("version"), [], |r| r.get(0))?;
    if version == 0 && !tx.prepare(sql!("schema-present"))?.exists([])? {
        return Ok(Observation::missing("uninitialized"));
    }
    if version != 303 {
        return Ok(Observation::missing("unsupported"));
    }
    if let Err(error) = state::validate(&tx) {
        if error.is::<rusqlite::Error>() {
            return Err(error);
        }
        eprintln!("Cannot validate run ledger: {error:#}");
        return Ok(Observation::missing("unreadable"));
    }
    let Some(run) = tx.query_row(sql!("run"), [], Run::read).optional()? else {
        return Ok(Observation::missing("uninitialized"));
    };
    ensure!(
        run.identity == spec.identity(),
        "Run identity does not match configuration"
    );
    let data = read(&tx, &run)?;
    tx.commit()?;
    let live = if with_live {
        live(spec, &run)?
    } else {
        Live::default()
    };
    Ok(Observation {
        availability: "ready",
        live,
        data: Some(data),
    })
}

fn observe<T>(
    spec: &Spec,
    with_live: bool,
    read: impl FnOnce(&Connection, &Run) -> Result<T>,
) -> Result<Observation<T>> {
    match query(spec, with_live, read) {
        Err(e)
            if e.downcast_ref::<rusqlite::Error>().is_some_and(|sql| {
                use rusqlite::ErrorCode::*;
                matches!(
                    sql.sqlite_error_code(),
                    Some(
                        DatabaseCorrupt
                            | NotADatabase
                            | CannotOpen
                            | PermissionDenied
                            | SystemIoFailure
                            | Unknown
                    )
                ) || matches!(
                    sql,
                    rusqlite::Error::FromSqlConversionFailure(..)
                        | rusqlite::Error::InvalidColumnType(..)
                )
            }) =>
        {
            eprintln!("Cannot read run ledger: {e:#}");
            Ok(Observation::missing("unreadable"))
        }
        other => other,
    }
}

fn rows<T>(
    db: &Connection,
    sql: &str,
    args: impl Params,
    map: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>> {
    Ok(db
        .prepare(sql)?
        .query_map(args, map)?
        .collect::<rusqlite::Result<_>>()?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Unit {
    pub id: String,
    root: String,
    package_name: Option<String>,
    contract: String,
    pub sources: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ranges: Option<Vec<SourceRange>>,
    source_lines: i64,
    pub status: String,
    base_commit: Option<String>,
    branch_commit: Option<String>,
    merged_commit: Option<String>,
    pub needs_reverify: bool,
    repair_attempts: i64,
    review_rounds: i64,
    order_index: i64,
    updated_at: i64,
    depends_on: Vec<String>,
}

fn unit(row: &Row<'_>) -> rusqlite::Result<Unit> {
    Ok(Unit {
        id: row.get("id")?,
        root: row.get("root")?,
        package_name: row.get("package_name")?,
        contract: row.get("contract")?,
        sources: decode(row, "sources_json")?,
        ranges: decode(row, "ranges_json")?,
        source_lines: row.get("source_lines")?,
        status: row.get("status")?,
        base_commit: row.get("base_commit")?,
        branch_commit: row.get("branch_commit")?,
        merged_commit: row.get("merged_commit")?,
        needs_reverify: row.get("needs_reverify")?,
        repair_attempts: row.get("repair_attempts")?,
        review_rounds: row.get("review_rounds")?,
        order_index: row.get("order_index")?,
        updated_at: row.get("updated_at")?,
        depends_on: vec![],
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Task {
    id: String,
    pub unit_id: String,
    description: String,
    sources: Vec<String>,
    paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ranges: Option<Vec<SourceRange>>,
    estimated_lines: Option<i64>,
    pub status: String,
    base_commit: Option<String>,
    commit_sha: Option<String>,
    attempts: i64,
    order_index: i64,
    updated_at: i64,
    depends_on: Vec<String>,
}

fn task(row: &Row<'_>) -> rusqlite::Result<Task> {
    Ok(Task {
        id: row.get("id")?,
        unit_id: row.get("unit_id")?,
        description: row.get("description")?,
        sources: decode(row, "sources_json")?,
        paths: decode(row, "paths_json")?,
        ranges: decode(row, "ranges_json")?,
        estimated_lines: row.get("estimated_lines")?,
        status: row.get("status")?,
        base_commit: row.get("base_commit")?,
        commit_sha: row.get("commit_sha")?,
        attempts: row.get("attempts")?,
        order_index: row.get("order_index")?,
        updated_at: row.get("updated_at")?,
        depends_on: vec![],
    })
}

pub fn task_context(spec: &Spec, id: &str) -> Result<(String, Value)> {
    observe(spec, false, |db, run| {
        let t = db.query_row(sql!("task-by-id"), [id], task).optional()?.with_context(|| format!("Unknown task: {id}"))?;
        Ok((run.id.clone(), json!({
            "id":t.id, "unitId":t.unit_id, "description":t.description, "sources":t.sources,
            "paths":t.paths, "status":t.status, "baseCommit":t.base_commit, "commitSha":t.commit_sha
        })))
    })?.required(spec)
}

fn deps(db: &Connection, sql: &str, args: impl Params) -> Result<HashMap<String, Vec<String>>> {
    let mut deps = HashMap::<String, Vec<String>>::new();
    for (id, dep) in rows(db, sql, args, |r| Ok((r.get(0)?, r.get(1)?)))? {
        deps.entry(id).or_default().push(dep);
    }
    Ok(deps)
}

fn units(db: &Connection) -> Result<Vec<Unit>> {
    let mut units = rows(db, sql!("units"), [], unit)?;
    let mut deps = deps(db, sql!("unit-deps"), [])?;
    for u in &mut units {
        u.depends_on = deps.remove(&u.id).unwrap_or_default();
    }
    Ok(units)
}

fn tasks(db: &Connection) -> Result<Vec<Task>> {
    let mut tasks = rows(db, sql!("tasks"), [], task)?;
    let mut deps = deps(db, sql!("task-deps"), [])?;
    for t in &mut tasks {
        t.depends_on = deps.remove(&t.id).unwrap_or_default();
    }
    Ok(tasks)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Check {
    pub name: String,
    pub passed: bool,
    pub severity: String,
    pub exit_code: Option<i64>,
    pub duration_ms: i64,
    output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    log_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    skipped: Option<bool>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Finding {
    id: String,
    message: String,
    paths: Vec<String>,
    #[serde(default = "major")]
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_ref: Option<String>,
}

fn major() -> String {
    "major".into()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Attempt {
    pub id: i64,
    session_id: String,
    pub unit_id: Option<String>,
    task_id: Option<String>,
    pub scope: String,
    pub kind: String,
    role: Option<String>,
    model: Option<String>,
    prompt_hash: Option<String>,
    base_commit: Option<String>,
    pub result_commit: Option<String>,
    pub status: String,
    pub summary: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read: Option<i64>,
    cache_write: Option<i64>,
    pub cost: Option<f64>,
    pub duration_ms: Option<i64>,
    started_at: i64,
    ended_at: Option<i64>,
    pub diagnostics: Option<String>,
    pub findings: Vec<Finding>,
    pub checks: Vec<Check>,
}

fn attempt_row(row: &Row<'_>) -> rusqlite::Result<Attempt> {
    let full = row.as_ref().column_index("diagnostics").is_ok();
    Ok(Attempt {
        id: row.get("id")?,
        session_id: row.get("session_id")?,
        unit_id: row.get("unit_id")?,
        task_id: row.get("task_id")?,
        scope: row.get("scope")?,
        kind: row.get("kind")?,
        role: row.get("role")?,
        model: row.get("model")?,
        prompt_hash: row.get("prompt_hash")?,
        base_commit: row.get("base_commit")?,
        result_commit: row.get("result_commit")?,
        status: row.get("status")?,
        summary: row.get("summary")?,
        input_tokens: row.get("input_tokens")?,
        output_tokens: row.get("output_tokens")?,
        cache_read: row.get("cache_read")?,
        cache_write: row.get("cache_write")?,
        cost: row.get("cost")?,
        duration_ms: row.get("duration_ms")?,
        started_at: row.get("started_at")?,
        ended_at: row.get("ended_at")?,
        diagnostics: if full { row.get("diagnostics")? } else { None },
        findings: if full {
            decode(row, "findings_json")?
        } else {
            vec![]
        },
        checks: if full {
            decode(row, "checks_json")?
        } else {
            vec![]
        },
    })
}

pub(super) fn attempt(spec: &Spec, id: i64) -> Result<Option<Value>> {
    Ok(observe(spec, false, |db, _| {
        let record = db
            .query_row(sql!("attempt-by-id"), [id], attempt_row)
            .optional()?;
        Ok(record.map(|a| json!(a)))
    })?
    .data
    .flatten())
}

fn guidance(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, i64>("id")?, "scope": row.get::<_, String>("scope")?,
        "targetId": row.get::<_, Option<String>>("target_id")?, "body": row.get::<_, String>("body")?,
        "active": row.get::<_, bool>("active")?, "origin": row.get::<_, String>("origin")?,
        "createdAt": row.get::<_, i64>("created_at")?
    }))
}

fn event(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, i64>("id")?, "sessionId": row.get::<_, Option<String>>("session_id")?,
        "kind": row.get::<_, String>("kind")?, "target": row.get::<_, Option<String>>("target")?,
        "fromCommit": row.get::<_, Option<String>>("from_commit")?, "toCommit": row.get::<_, Option<String>>("to_commit")?,
        "archiveRef": row.get::<_, Option<String>>("archive_ref")?, "detail": decode::<Value>(row, "detail_json")?,
        "createdAt": row.get::<_, i64>("created_at")?
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Checkpoint {
    pub name: String,
    stage: i64,
    pub commit: String,
    tree: String,
    unit_id: Option<String>,
    created_at: i64,
}

fn checkpoints(db: &Connection) -> Result<Vec<Checkpoint>> {
    rows(db, sql!("checkpoints"), [], |row| {
        Ok(Checkpoint {
            name: row.get("name")?,
            stage: row.get("stage")?,
            commit: row.get("commit_sha")?,
            tree: row.get("tree_sha")?,
            unit_id: row.get("unit_id")?,
            created_at: row.get("created_at")?,
        })
    })
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Totals {
    calls: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read: i64,
    cache_write: i64,
    cost: Option<f64>,
}

fn totals(db: &Connection) -> Result<(Totals, i64)> {
    Ok(db.query_row(sql!("cost-totals"), [], |row| {
        Ok((
            Totals {
                calls: row.get("calls")?,
                input_tokens: row.get("input_tokens")?,
                output_tokens: row.get("output_tokens")?,
                cache_read: row.get("cache_read")?,
                cache_write: row.get("cache_write")?,
                cost: row.get("cost")?,
            },
            row.get("active_count")?,
        ))
    })?)
}

fn counts(db: &Connection, sql: &str) -> Result<Value> {
    let mut counts = HashMap::from([
        ("total", 0),
        ("done", 0),
        ("inProgress", 0),
        ("paused", 0),
        ("failed", 0),
        ("pending", 0),
    ]);
    for (status, count) in rows(db, sql, [], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })? {
        *counts.entry("total").or_default() += count;
        let bucket = match status.as_str() {
            "running" | "verifying" | "reviewing" => "inProgress",
            "paused" => "paused",
            "failed" => "failed",
            "done" => "done",
            _ => "pending",
        };
        *counts.entry(bucket).or_default() += count;
    }
    Ok(json!(counts))
}

fn run_summary(db: &Connection, run: &Run) -> Result<Value> {
    let (totals, active) = totals(db)?;
    let mut recent = rows(db, sql!("recent-events"), [20], event)?;
    recent.reverse();
    Ok(json!({
        "marker":run.marker(), "run":run,
        "units":counts(db,sql!("unit-status-counts"))?, "tasks":counts(db,sql!("task-status-counts"))?,
        "totals":totals, "activeCount":active, "checkpoints":checkpoints(db)?,
        "activeGuidance":rows(db, sql!("active-guidance-list"), [], guidance)?, "recentEvents":recent
    }))
}

pub fn summary(spec: &Spec) -> Result<Value> {
    let data = observe(spec, true, run_summary)?;
    Ok(json!({"availability":data.availability, "live":data.live, "summary":data.data}))
}

pub(super) fn required_summary(spec: &Spec) -> Result<Value> {
    observe(spec, false, run_summary)?.required(spec)
}

pub(super) fn inspect(spec: &Spec, view: &str) -> Result<Value> {
    observe(spec, false, |db, _| {
        Ok(match view {
            "units" => json!(units(db)?),
            "tasks" => json!(tasks(db)?),
            "guidance" => json!(rows(db, sql!("guidance"), [], guidance)?),
            "checkpoints" => json!(checkpoints(db)?),
            "cost" => json!(totals(db)?.0),
            "failures" => json!(rows(db, sql!("failed-attempts"), [], attempt_row)?),
            "events" => json!(rows(db, sql!("events"), [], event)?),
            "attempts" => json!(rows(db, sql!("attempts"), [], attempt_row)?),
            _ => bail!("Invalid inspection view: {view}"),
        })
    })?
    .required(spec)
}

pub(super) struct Facts {
    pub run: Value,
    pub marker: Value,
    pub units: Vec<Unit>,
    pub tasks: Vec<Task>,
    pub attempts: Vec<Attempt>,
    pub checkpoints: Vec<Checkpoint>,
    pub events: Vec<Value>,
    pub guidance: Vec<Value>,
    pub totals: Totals,
}

pub(super) fn facts(spec: &Spec) -> Result<Observation<Facts>> {
    observe(spec, true, |db, run| {
        Ok(Facts {
            run: omit(run, &["identity", "owner", "revision", "headTree"])?,
            marker: run.marker(),
            units: units(db)?,
            tasks: tasks(db)?,
            attempts: rows(db, sql!("attempts"), [], attempt_row)?,
            checkpoints: checkpoints(db)?,
            events: rows(db, sql!("events"), [], event)?,
            guidance: rows(db, sql!("guidance"), [], guidance)?,
            totals: totals(db)?.0,
        })
    })
}

pub(super) fn omit(value: impl Serialize, fields: &[&str]) -> Result<Value> {
    let mut value = serde_json::to_value(value)?;
    let object = value.as_object_mut().context("Expected a record")?;
    for field in fields {
        object.remove(*field);
    }
    Ok(value)
}

#[cfg(feature = "ui")]
pub(super) fn invalidation(spec: &Spec) -> Result<Value> {
    let obs = observe(spec, true, |_, run| Ok(run.marker()))?;
    let marker = obs
        .data
        .unwrap_or_else(|| json!({"revision":0, "runId":null}));
    Ok(
        json!({"revision":marker["revision"], "runId":marker["runId"], "availability":obs.availability,
        "liveActive":obs.live.active, "livePhase":obs.live.phase, "liveDetail":obs.live.detail, "liveCheck":obs.live.check}),
    )
}

#[cfg(feature = "ui")]
pub(super) fn ownership(spec: &Spec) -> Result<super::dashboard::Ownership> {
    Ok(observe(spec, false, |db, run| {
        let mut owners = super::dashboard::Ownership::new(&json!(run));
        let mut query = db.prepare(sql!("unit-sources"))?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            owners.add(
                &row.get::<_, String>("unit_id")?,
                &decode::<Vec<String>>(row, "sources_json")?,
                &decode::<Vec<SourceRange>>(row, "ranges_json")?,
            );
        }
        Ok(owners)
    })?
    .data
    .unwrap_or_default())
}

#[cfg(feature = "ui")]
pub(super) fn page(
    spec: &Spec,
    attempts: bool,
    filter: &HashMap<String, String>,
    limit: i64,
    offset: i64,
) -> Result<Value> {
    use rusqlite::params;
    let param = |key: &str| filter.get(key).filter(|s| !s.is_empty());
    let (unit_id, task_id, status) = (param("unit"), param("task"), param("status"));
    Ok(observe(spec,false, |db,_| {
        let (total,items): (i64, Vec<Value>) = if attempts {
            let total = db.query_row(sql!("attempts-count"),params![unit_id,unit_id,task_id,task_id,status,status],|r|r.get(0))?;
            let attempts = rows(db,sql!("attempts-page"),params![unit_id,unit_id,task_id,task_id,status,status,limit,offset],attempt_row)?;
            (total,attempts.into_iter().map(|a|omit(a,&["diagnostics","checks","findings"])).collect::<Result<_>>()?)
        } else {
            let total = db.query_row(sql!("units-count"),params![status,status],|r|r.get(0))?;
            let mut units = rows(db,sql!("units-page"),params![status,status,limit,offset],unit)?;
            let ids = units.iter().map(|u| &u.id).collect::<Vec<_>>();
            let mut deps = deps(db,sql!("unit-deps-for-ids"),[serde_json::to_string(&ids)?])?;
            for u in &mut units { u.depends_on = deps.remove(&u.id).unwrap_or_default(); }
            (total,units.into_iter().map(|u|json!(u)).collect())
        };
        Ok(json!({"items":items,"total":total,"hasMore":offset + i64::try_from(items.len())? < total}))
    })?.data.unwrap_or_else(||json!({"items":[],"total":0,"hasMore":false})))
}

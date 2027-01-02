use crate::{
    agents,
    config::Spec,
    domain, knowledge, languages, migration, observe, recovery,
    state::{self, Store},
    workspace::{self, Git, Locks},
};
use anyhow::{Context, Result, bail, ensure};
use cadre::{Policy, Session};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Deserialize)]
#[serde(
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    Run {
        #[serde(default)]
        until: domain::Stop,
        #[serde(default)]
        dry_run: bool,
    },
    Resume {
        #[serde(default)]
        until: domain::Stop,
        #[serde(default)]
        dry_run: bool,
    },
    Retry {
        target: String,
        model: Option<String>,
        #[serde(default)]
        guidance: Vec<String>,
        #[serde(default)]
        until: domain::Stop,
        #[serde(default)]
        dry_run: bool,
    },
    Replan {
        unit_id: String,
        reason: Option<String>,
        #[serde(default)]
        guidance: Vec<String>,
    },
    Undo {
        target: String,
        #[serde(default)]
        dry_run: bool,
    },
    Rewind {
        checkpoint: String,
    },
}

impl Action {
    pub(crate) fn stop(&self) -> &domain::Stop {
        match self {
            Self::Run { until, .. } | Self::Resume { until, .. } | Self::Retry { until, .. } => {
                until
            }
            _ => &domain::Stop::Final,
        }
    }
}

pub(crate) fn required<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Missing {key}"))
}

#[derive(Debug, thiserror::Error)]
#[error("Migration cancelled")]
pub(crate) struct Cancelled;

pub(crate) fn check_cancel(cancel: &CancellationToken) -> Result<()> {
    ensure!(!cancel.is_cancelled(), Cancelled);
    Ok(())
}

fn check_paths(spec: &Spec) -> Result<()> {
    let source = &spec.source.path;
    let target = &spec.target.path;
    let state = &spec.state_dir;
    ensure!(
        source.is_dir(),
        "Missing source directory: {}",
        source.display()
    );
    ensure!(
        !source.starts_with(target)
            && !source.starts_with(state)
            && !target.starts_with(state)
            && !state.starts_with(target),
        "Source, target and run state must use distinct roots"
    );
    for path in [target, state] {
        let anchor = path
            .ancestors()
            .find(|p| p.exists())
            .context("Missing parent")?;
        ensure!(
            anchor.is_dir() && !anchor.metadata()?.permissions().readonly(),
            "Cannot write to {}",
            anchor.display()
        );
    }
    Ok(())
}

pub(crate) fn confinement(report: cadre::Report) -> Result<Value> {
    let proof = report.proof.context("No confinement proof")?;
    ensure!(
        report.status == cadre::Status::Completed
            && proof.protected_write_denied
            && proof.workspace_writable
            && proof.network_denied,
        "OS confinement is required"
    );
    Ok(json!({"confined":true,"ok":true,"mechanism":std::env::consts::OS,"proof":proof}))
}

pub async fn preflight(spec: &Spec, skip_index: bool) -> Result<Value> {
    check_paths(spec)?;
    let git = workspace::preflight(spec)?;
    let source = knowledge::probe(spec, skip_index)?;
    let commands = languages::preflight(spec)?;
    let agent = agents::preflight(spec)?;
    let scratch = tempfile::tempdir()?;
    let session = Session::builder()
        .policy(Policy {
            root: scratch.path().canonicalize()?,
            writable: true,
            ..Default::default()
        })
        .open()
        .await?;
    let proof = session.verify().await;
    session.close().await?;
    Ok(
        json!({"ok":true,"version":env!("CARGO_PKG_VERSION"),"git":git,"agent":agent,
        "confinement":confinement(proof?)?,"commands":commands,"files":source["selectedFiles"],"indexers":source["indexers"]}),
    )
}

fn preview(spec: &Spec, action: &Action) -> Result<Value> {
    check_paths(spec)?;
    languages::capabilities(spec)?;
    let source = knowledge::probe(spec, true)?;
    let mut out = json!({"mode":"Dry-run","executed":false,"target":spec.target.path,
        "database":spec.database(),"selectedFiles":source["selectedFiles"],"assets":spec.source.assets.len(),
        "indexers":source["indexers"],"runtime":spec.agents.runtime,"concurrency":spec.agents.concurrency,
        "until":action.stop()});
    if !matches!(action, Action::Run { .. }) {
        let snapshot = observe::inspect(spec, None, None)?;
        out["status"] = snapshot["run"]["status"].clone();
        if let Some(cp) = snapshot["checkpoints"]
            .as_array()
            .and_then(|items| items.last())
        {
            out["head"] = cp.clone();
        }
    }
    if let Action::Retry { target, .. } = action {
        out["undoPreview"] = recovery::preview(spec, target)?;
    }
    Ok(out)
}

pub async fn command(
    spec: Spec,
    action: &str,
    input: Value,
    cancel: CancellationToken,
) -> Result<Value> {
    check_cancel(&cancel)?;
    match action {
        "preflight" => preflight(&spec, input["skipIndex"] == true).await,
        "inspect" => observe::inspect(&spec, input["view"].as_str(), input["id"].as_str()),
        "report" => observe::report(&spec),
        "guidance" => state::add_guidance(
            &spec,
            required(&input, "scope")?,
            input["targetId"].as_str(),
            required(&input, "body")?,
        ),
        "guidance/toggle" => state::toggle(
            &spec,
            input["id"].as_i64().context("Expected guidance id")?,
            input["active"].as_bool().context("Expected active flag")?,
        ),
        "guidance/list" => {
            let mut entries = observe::inspect(&spec, Some("guidance"), None)?;
            if input["active"] == true {
                entries
                    .as_array_mut()
                    .context("Invalid guidance")?
                    .retain(|entry| entry["active"] == true);
            }
            Ok(entries)
        }
        "task/code" | "task/file" => task_code(&spec, action, &input),
        "retry/preview" => recovery::preview(&spec, required(&input, "target")?),
        "export" => {
            ensure!(state::has_run(&spec)?, "No run to export");
            export(&spec, &input)
        }
        _ => {
            migrate(
                spec,
                serde_json::from_value(json!({(action):input}))?,
                cancel,
            )
            .await
        }
    }
}

fn now() -> Result<u128> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())
}

pub(crate) struct Live {
    path: std::path::PathBuf,
    started: u128,
}

impl Live {
    pub fn phase(&self, store: &Store, phase: &str) -> Result<()> {
        let mut file =
            tempfile::NamedTempFile::new_in(self.path.parent().context("Missing state root")?)?;
        serde_json::to_writer(
            &mut file,
            &json!({"runId":store.run_id,"session":store.session,
            "phase":phase,"started":self.started,"updated":now()?,"pid":std::process::id()}),
        )?;
        file.persist(&self.path)?;
        Ok(())
    }
}

pub async fn migrate(spec: Spec, action: Action, cancel: CancellationToken) -> Result<Value> {
    check_cancel(&cancel)?;
    let create = matches!(action, Action::Run { .. });
    let present = state::has_run(&spec)?;
    if create {
        ensure!(!present, "Run exists; use resume");
    } else {
        ensure!(present, "No run exists; start with run");
    }
    match &action {
        Action::Undo {
            target,
            dry_run: true,
        } => return recovery::preview(&spec, target),
        Action::Run { dry_run: true, .. }
        | Action::Resume { dry_run: true, .. }
        | Action::Retry { dry_run: true, .. } => return preview(&spec, &action),
        Action::Retry {
            target,
            model,
            guidance,
            ..
        } => {
            ensure!(
                model.as_ref().is_none_or(|m| !m.starts_with('-')
                    && !m.trim().is_empty()
                    && !m.contains('\0')),
                "Invalid model"
            );
            ensure!(
                guidance.iter().all(|line| !line.trim().is_empty()),
                "Empty guidance"
            );
            recovery::preview(&spec, target)?;
        }
        Action::Replan {
            unit_id, guidance, ..
        } => {
            ensure!(
                domain::valid_id(unit_id) && guidance.iter().all(|line| !line.trim().is_empty()),
                "Invalid replan input"
            );
        }
        _ => {}
    }
    if !matches!(action, Action::Undo { .. } | Action::Rewind { .. }) {
        check_paths(&spec)?;
    }
    if create && action.stop() != &domain::Stop::Init {
        preflight(&spec, false).await?;
    }
    check_cancel(&cancel)?;
    let _locks = Locks::acquire(&spec)?;
    let prior = if matches!(
        action,
        Action::Rewind { .. } | Action::Undo { .. } | Action::Replan { .. }
    ) {
        Some(state::resting(&state::reader(&spec)?)?)
    } else {
        None
    };
    let live = Live {
        path: spec.state_dir.join("live.json"),
        started: now()?,
    };
    let store = Store::claim(&spec, create)?;
    let outcome = async {
        live.phase(&store, "starting")?;
        let git = Git::open(&spec, &store.run_id)?;
        git.reconcile(&store.refs()?)?;
        check_cancel(&cancel)?;
        match &action {
            Action::Rewind { checkpoint } => recovery::rewind(&store, &git, checkpoint),
            _ => migration::execute(&spec, &store, git, &action, &live, cancel.clone()).await,
        }
    }
    .await;
    let (status, error) = match &outcome {
        Err(e) if cancel.is_cancelled() => ("cancelled".into(), Some(e.to_string())),
        Err(e) if e.is::<migration::Paused>() || e.is::<migration::Budget>() => {
            ("paused".into(), Some(e.to_string()))
        }
        Err(_) if let Some(previous) = prior => previous,
        Err(e) => ("failed".into(), Some(format!("{e:#}"))),
        Ok(_) => store.read(state::resting)?,
    };
    let finish = store.finish(
        if status == "running" {
            "paused"
        } else {
            &status
        },
        error.as_deref(),
    );
    let cleanup = fs::remove_file(&live.path);
    let reports = observe::write_reports(&spec, &store.session);
    finish?;
    if let Err(e) = cleanup
        && e.kind() != std::io::ErrorKind::NotFound
    {
        return Err(e.into());
    }
    reports?;
    outcome
}

pub(crate) fn checkpoint(spec: &Spec, name: &str) -> Result<Value> {
    let records = observe::inspect(spec, Some("checkpoints"), None)?;
    records
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["name"] == name))
        .cloned()
        .with_context(|| format!("Unknown checkpoint: {name}"))
}

fn export(spec: &Spec, input: &Value) -> Result<Value> {
    let _locks = Locks::acquire(spec)?;
    let run = observe::inspect(spec, None, None)?["run"].take();
    let git = Git::read_only(spec, required(&run, "id")?)?;
    let source = input["source"].as_str().unwrap_or("head");
    let cp = if source == "head" {
        let head = required(&run, "headCommit")?;
        let rows = observe::inspect(spec, Some("checkpoints"), None)?;
        match rows
            .as_array()
            .and_then(|items| items.iter().rev().find(|cp| cp["commit"] == head))
        {
            Some(cp) => cp.clone(),
            None => {
                json!({"name":"head","stage":3,"commit":head,"tree":git.tree(head)?,"unitId":null,"createdAt":run["updatedAt"]})
            }
        }
    } else {
        checkpoint(spec, source)?
    };
    let dest = required(input, "ref")?;
    let oid = required(&cp, "commit")?;
    git.export(oid, dest, input["expected"].as_str())?;
    state::record_export(
        spec,
        dest,
        oid,
        &json!({"source":source,"checkpoint":cp["name"]}),
    )
    .context("Git export succeeded but recording the export failed")?;
    Ok(cp)
}

fn preview_file(path: &str, bytes: Option<&[u8]>) -> Value {
    let binary = bytes.is_some_and(|v| v.iter().take(8192).any(|b| *b == 0));
    let content = bytes
        .filter(|_| !binary)
        .map(|v| String::from_utf8_lossy(&v[..v.len().min(262144)]));
    json!({"path":path,"content":content,"binary":binary,"missing":bytes.is_none(),
        "truncated":!binary && bytes.is_some_and(|v|v.len()>262144)})
}

fn source_preview(spec: &Spec, path: &str) -> Result<Value> {
    let (fp, manifest) =
        state::binding(&state::reader(spec)?)?.context("Missing source binding")?;
    let source = knowledge::open_bound(spec, &fp, &manifest)?;
    let (bytes, _) = source.read_file(path)?;
    Ok(preview_file(path, Some(&bytes)))
}

fn task_code(spec: &Spec, action: &str, input: &Value) -> Result<Value> {
    let id = required(input, "taskId")?;
    let (run, task) = observe::task_context(spec, id)?;
    let file = if action == "task/file" {
        let path = required(input, "path")?;
        ensure!(domain::valid_path(path), "Invalid file path");
        match required(input, "side")? {
            "source" => {
                ensure!(
                    task["sources"]
                        .as_array()
                        .is_some_and(|items| items.iter().any(|p| p == path)),
                    "Unknown source file"
                );
                return Ok(json!({"file":source_preview(spec,path)?,"diff":null}));
            }
            "target" => Some(path),
            _ => bail!("Invalid side"),
        }
    } else {
        None
    };
    let mut paths: BTreeSet<String> = serde_json::from_value(task["paths"].clone())?;
    let mut base = task["baseCommit"].clone();
    let mut old = BTreeSet::new();
    let mut new = BTreeSet::new();
    if let Some(oid) = task["commitSha"].as_str() {
        let git = Git::read_only(spec, &run)?;
        let parent = git.parent(oid)?;
        paths.extend(git.changed(&parent, oid)?);
        new.extend(git.files(oid)?);
        if let Some(path) = file {
            ensure!(paths.contains(path), "Unknown target file");
            let data = new
                .contains(path)
                .then(|| git.read(oid, path))
                .transpose()?;
            return Ok(
                json!({"file":preview_file(path,data.as_deref()),"diff":git.diff_file(&parent,oid,path)?}),
            );
        }
        old.extend(git.files(&parent)?);
        base = json!(parent);
    } else if let Some(path) = file {
        ensure!(paths.contains(path), "Unknown target file");
        return Ok(json!({"file":preview_file(path,None),"diff":""}));
    }
    let targets = paths
        .iter()
        .map(|path| {
            let change = match (old.contains(path), new.contains(path)) {
                (true, true) => "modified",
                (true, false) => "deleted",
                (false, true) => "added",
                _ => "planned",
            };
            json!({"path":path,"change":change})
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"taskId":id,"unitId":task["unitId"],"status":task["status"],"description":task["description"],
        "baseCommit":base,"commitSha":task["commitSha"],"sources":task["sources"],"targets":targets}),
    )
}

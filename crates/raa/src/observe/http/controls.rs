use super::{App, bad, error, missing, number};
use crate::{
    backend,
    config::Spec,
    domain::{Stop, valid_id},
    workspace,
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::{
    runtime::Handle,
    sync::{Mutex, watch},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

fn config(spec: &Spec) -> Value {
    json!({
        "name":spec.name,"sourcePath":spec.source.path,"sourceLanguages":spec.source.languages,
        "targetPath":spec.target.path,"targetLanguage":spec.target.language,"stateDir":spec.state_dir,
        "runtime":spec.agents.runtime,"concurrency":spec.agents.concurrency,
        "reviewMode":spec.checks.review,"lintMode":spec.checks.lint,"hasOracle":spec.target.oracle.is_some(),
        "maxRepairAttempts":spec.budgets.max_repair_attempts,"maxReviewRounds":spec.budgets.max_review_rounds,
        "onExhausted":spec.budgets.on_exhausted,
    })
}

pub(super) fn document(spec: &Spec) -> Result<Value> {
    let mut redacted = spec.clone();
    for value in redacted.agents.env.values_mut() {
        *value = "[redacted]".into();
    }
    for value in &mut redacted.agents.extra_args {
        *value = "[redacted]".into();
    }
    for indexer in redacted.source.indexing.indexers.values_mut() {
        for value in indexer.env.values_mut() {
            *value = "[redacted]".into();
        }
    }
    for language in redacted.languages.values_mut() {
        if let Some(env) = &mut language.cache_env {
            for value in env.values_mut() {
                *value = "[redacted]".into();
            }
        }
    }
    Ok(json!({"path":null,"config":serde_json::to_value(redacted)?}))
}

fn preflight(result: Result<Value>) -> Value {
    let r = match result {
        Ok(v) => v,
        Err(e) => return json!({"ok":false,"error":e.to_string()}),
    };
    let mut value = json!({
        "ok":r["ok"], "version":r["version"], "gitVersion":r["git"]["version"],
        "gitInitRequired":r["git"]["initializationRequired"], "files":r["files"],
        "indexers":r["indexers"], "commands":r["commands"], "confinement":r["confinement"]["mechanism"],
        "agentRuntime":r["agent"]["runtime"]
    });
    if let Some(version) = r["agent"].get("version") {
        value["agentVersion"] = version.clone();
    }
    value
}

struct Managed {
    cancel: CancellationToken,
    job: JoinHandle<()>,
}

pub(super) struct Controls {
    pub read_only: bool,
    pub changes: watch::Sender<Value>,
    active: Mutex<Option<Managed>>,
}

impl Controls {
    pub fn new(spec: &Spec, read_only: bool) -> Self {
        let state = json!({
            "config":config(spec), "canReadCode":true,
            "status":{"writable":!read_only,"managedActive":false,"activeAction":null,"lastError":null}
        });
        Self {
            read_only,
            changes: watch::channel(state).0,
            active: Mutex::new(None),
        }
    }

    pub fn state(&self) -> Value {
        self.changes.borrow().clone()
    }

    pub async fn drain(&self) -> Result<()> {
        let active = self.active.lock().await.take();
        if let Some(managed) = active {
            managed.cancel.cancel();
            managed.job.await?;
        }
        Ok(())
    }

    async fn launch(&self, app: &Arc<App>, action: &'static str, input: Value) -> Result<Response> {
        let mut active = self.active.lock().await;
        if active.as_ref().is_some_and(|a| !a.job.is_finished()) {
            return Ok(error(
                StatusCode::CONFLICT,
                "Migration action already running",
            ));
        }
        if let Some(previous) = active.take() {
            previous.job.await?;
        }
        if app.read(workspace::session_locked).await? {
            return Ok(error(
                StatusCode::CONFLICT,
                "Another migration session is currently active",
            ));
        }
        let label = match action {
            "retry" => format!(
                "retry {}",
                input["target"].as_str().context("Missing target")?
            ),
            "replan" => format!(
                "replan {}",
                input["unitId"].as_str().context("Missing unitId")?
            ),
            _ => action.into(),
        };
        self.changes.send_modify(|state| {
            state["status"] = json!({
                "writable":true,"managedActive":true,"activeAction":label,"lastError":null
            })
        });
        let started = self.state();
        let app = app.clone();
        let cancel = app.shutdown.child_token();
        let child = cancel.clone();
        let job =
            tokio::spawn(async move {
                let result = command(&app, action, input, child.clone()).await;
                let last_error = result
                    .err()
                    .filter(|_| !child.is_cancelled())
                    .map(|e| e.to_string());
                app.control.changes.send_modify(|state|state["status"]=json!({
                "writable":true,"managedActive":false,"activeAction":null,"lastError":last_error
            }));
            });
        *active = Some(Managed { cancel, job });
        Ok((StatusCode::ACCEPTED, Json(started)).into_response())
    }
}

pub(super) async fn command(
    app: &Arc<App>,
    action: &'static str,
    input: Value,
    cancel: CancellationToken,
) -> Result<Value> {
    let spec = app.spec.clone();
    let runtime = Handle::current();
    let permit = app.reads.clone().acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        runtime.block_on(backend::command(spec, action, input, cancel))
    })
    .await?
}

fn normalize(action: &str, input: &mut Value) -> Result<()> {
    let allowed: &[&str] = match action {
        "preflight" => &["skipIndex"],
        "run" | "resume" => &["until"],
        "retry/preview" => &["target"],
        "retry" => &["target", "until", "model", "guidance"],
        "replan" => &["unitId", "reason", "guidance"],
        "guidance" => &["scope", "targetId", "body"],
        "guidance/toggle" => &["active"],
        "export" => &["source", "ref", "expected"],
        _ => &[],
    };
    let fields = input.as_object_mut().context("Expected a JSON object")?;
    for (key, value) in fields {
        ensure!(allowed.contains(&key.as_str()), "Unknown field: {key}");
        match key.as_str() {
            "until" => ensure!(
                value.as_str().is_some_and(|s| s.parse::<Stop>().is_ok()),
                "Invalid stop boundary"
            ),
            "skipIndex" | "active" => ensure!(value.is_boolean(), "Expected a boolean for {key}"),
            "guidance" => {
                for item in value
                    .as_array_mut()
                    .context("Expected an array of guidance strings")?
                {
                    let line = item.as_str().context("Expected guidance text")?.trim();
                    ensure!(!line.is_empty(), "Empty guidance");
                    *item = json!(line);
                }
            }
            "targetId" if value.is_null() => {}
            "unitId" | "target" | "scope" => ensure!(value.is_string(), "Expected text for {key}"),
            _ => {
                let text = value.as_str().context("Expected text")?.trim();
                ensure!(!text.is_empty(), "Empty {key}");
                if key == "model" {
                    ensure!(
                        !text.starts_with('-') && !text.contains('\0'),
                        "Invalid model name"
                    );
                }
                *value = json!(text);
            }
        }
    }
    match action {
        "retry" | "retry/preview" => {
            let target = input["target"].as_str().context("Missing target")?;
            let id = target
                .strip_prefix("task:")
                .or_else(|| target.strip_prefix("unit:"))
                .unwrap_or(target);
            ensure!(valid_id(id), "Invalid retry target");
        }
        "replan" => ensure!(
            input["unitId"].as_str().is_some_and(valid_id),
            "Invalid unit id"
        ),
        "guidance" => {
            ensure!(
                matches!(input["scope"].as_str(), Some("global" | "unit" | "task")),
                "Invalid scope"
            );
            ensure!(
                input["scope"] == "global" || input["targetId"].is_string(),
                "Missing targetId"
            );
            ensure!(input["body"].is_string(), "Missing body");
        }
        "guidance/toggle" => ensure!(input["active"].is_boolean(), "Missing active flag"),
        "export" => {
            ensure!(input["ref"].is_string(), "Missing ref");
            if input.get("source").is_none() {
                input["source"] = json!("head");
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) async fn post(app: &Arc<App>, path: &str, mut input: Value) -> Result<Response> {
    let mut guidance_id = None;
    let action = match path {
        "/api/preflight" => "preflight",
        "/api/run" => "run",
        "/api/resume" => "resume",
        "/api/retry" => "retry",
        "/api/retry/preview" => "retry/preview",
        "/api/replan" => "replan",
        "/api/cancel" => "cancel",
        "/api/guidance" => "guidance",
        "/api/export" => "export",
        _ if let Some(id) = path
            .strip_prefix("/api/guidance/")
            .and_then(|p| p.strip_suffix("/toggle")) =>
        {
            let Ok(id) = number(id, 1) else {
                return Ok(bad("Invalid guidance id"));
            };
            guidance_id = Some(id);
            "guidance/toggle"
        }
        _ => return Ok(missing()),
    };
    if let Err(e) = normalize(action, &mut input) {
        return Ok(error(StatusCode::BAD_REQUEST, e));
    }
    if let Some(id) = guidance_id {
        input["id"] = json!(id);
    }
    if action == "cancel" {
        if let Some(managed) = app.control.active.lock().await.as_ref() {
            managed.cancel.cancel();
        }
        app.control.changes.send_modify(|_| {});
        return Ok(Json(app.control.state()).into_response());
    }
    if matches!(action, "run" | "resume" | "retry" | "replan") {
        return app.control.launch(app, action, input).await;
    }
    let result = command(app, action, input, app.shutdown.child_token()).await;
    if action == "preflight" {
        return Ok(Json(preflight(result)).into_response());
    }
    let value = match result {
        Ok(value) => value,
        Err(e) => {
            let status = match action {
                "retry/preview" | "guidance/toggle" => StatusCode::NOT_FOUND,
                _ => StatusCode::BAD_REQUEST,
            };
            return Ok(error(status, e));
        }
    };
    if action != "retry/preview" {
        app.control.changes.send_modify(|_| {});
    }
    let status = if action == "guidance" {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(value)).into_response())
}

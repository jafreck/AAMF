use std::num::NonZeroU64;
use std::path::PathBuf;

use anyhow::{Result, bail, ensure};
use clap::{Args, Parser, Subcommand};
use raa::domain::Stop;
use serde_json::{Value, json};

#[derive(Parser)]
#[command(name = "raa", version, about = "Rewrite Almost Anything")]
pub struct Cli {
    #[arg(
        short,
        long,
        global = true,
        value_name = "PATH",
        default_value = "migration.config.json",
        help = "Migration configuration file"
    )]
    pub config: PathBuf,
    #[arg(long, global = true, help = "Output machine-readable JSON")]
    pub json: bool,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    #[command(flatten)]
    Backend(Action),
    #[command(about = "Launch the live workbench UI and control plane")]
    Ui {
        #[arg(long, default_value_t = 0, help = "Localhost HTTP port")]
        port: u16,
        #[arg(long, help = "Open dashboard in the default browser")]
        open: bool,
        #[arg(long, help = "Serve the dashboard without control-plane mutations")]
        read_only: bool,
    },
    #[command(hide = true)]
    LoreMcp { path: PathBuf },
}

#[derive(Args)]
pub struct Run {
    #[arg(
        long,
        default_value = "final",
        value_name = "BOUNDARY",
        help = "init, plan, skeleton, unit:<id>, or final"
    )]
    until: Stop,
    #[arg(long, help = "Preview without dispatching agents")]
    dry_run: bool,
    #[arg(long, help = "Serve a read-only workbench during execution")]
    pub ui: bool,
    #[arg(
        long,
        default_value_t = 0,
        value_name = "PORT",
        help = "Localhost HTTP port for --ui"
    )]
    pub ui_port: u16,
    #[arg(long, help = "Open the dashboard browser when --ui is enabled")]
    pub open: bool,
}

#[derive(Subcommand)]
pub enum Action {
    #[command(about = "Check source, Git, confinement, indexers, toolchain, and runtime")]
    Preflight {
        #[arg(long, help = "Skip SCIP executable check")]
        skip_index: bool,
    },
    #[command(about = "Start a fresh migration")]
    Run(Run),
    #[command(about = "Resume a paused or interrupted migration")]
    Resume(Run),
    #[command(about = "Selectively undo a task or unit and its dependents")]
    Undo {
        target: String,
        #[arg(
            long,
            help = "Preview invalidated and preserved work without modifying state"
        )]
        dry_run: bool,
    },
    #[command(about = "Rewind to init, plan, skeleton, or unit:<id>")]
    Rewind { checkpoint: String },
    #[command(about = "Undo target if committed, optionally record guidance, and re-run")]
    Retry {
        target: String,
        #[command(flatten)]
        run: Run,
        #[arg(
            long,
            value_name = "NAME",
            help = "Override model for this retry session"
        )]
        model: Option<String>,
        #[arg(
            long,
            value_name = "TEXT",
            help = "Persist guidance on the target (repeatable)"
        )]
        guidance: Vec<String>,
    },
    #[command(about = "Ask the planner to revise an unfinished unit")]
    Replan {
        unit_id: String,
        #[arg(long, value_name = "TEXT", help = "Reason for replanning")]
        reason: Option<String>,
        #[arg(
            long,
            value_name = "TEXT",
            help = "Add unit guidance before replanning (repeatable)"
        )]
        guidance: Vec<String>,
    },
    #[command(subcommand, about = "Manage persistent scoped guidance")]
    Guidance(Guidance),
    #[command(about = "Export head, a checkpoint name, or unit:<id> to a Git ref")]
    Export {
        #[arg(default_value = "head")]
        source: String,
        #[arg(
            long = "ref",
            value_name = "REF",
            help = "Destination branch name or full branch or tag ref"
        )]
        reference: Option<String>,
        #[arg(
            long,
            value_name = "NAME",
            help = "Destination tag name under refs/tags/"
        )]
        tag: Option<String>,
        #[arg(
            long,
            value_name = "OID",
            help = "Expected current destination commit OID"
        )]
        expect: Option<String>,
    },
    #[command(
        about = "Inspect snapshot, units, tasks, guidance, checkpoints, cost, failures, events, attempts, or attempt <id>"
    )]
    Inspect {
        view: Option<String>,
        id: Option<NonZeroU64>,
    },
    #[command(about = "Render run summary as Markdown or JSON")]
    Report,
}

#[derive(Subcommand)]
pub enum Guidance {
    #[command(about = "Add a persistent guidance entry")]
    Add {
        text: String,
        #[arg(long, value_name = "ID", conflicts_with = "task")]
        unit: Option<String>,
        #[arg(long, value_name = "ID")]
        task: Option<String>,
    },
    #[command(about = "List stored guidance entries")]
    List {
        #[arg(long, help = "Show only active guidance")]
        active: bool,
    },
    #[command(about = "Disable a guidance entry without deleting it")]
    Disable { id: NonZeroU64 },
    #[command(about = "Re-enable a disabled guidance entry")]
    Enable { id: NonZeroU64 },
}

fn destination(reference: Option<&str>, tag: Option<&str>) -> Result<String> {
    let (name, branch, label) = match (reference, tag) {
        (Some(_), Some(_)) => bail!("Specify either --ref or --tag, not both"),
        (None, None) => bail!("Specify either --ref or --tag"),
        (Some(name), None) => (name.trim(), true, "ref"),
        (None, Some(name)) => (name.trim(), false, "tag"),
    };
    if name.is_empty() {
        bail!(
            "{} name cannot be empty",
            if branch { "Ref" } else { "Tag" }
        );
    }
    if name.starts_with("refs/") {
        let valid = |prefix| {
            name.strip_prefix(prefix)
                .is_some_and(|tail| !tail.is_empty())
        };
        ensure!(
            valid("refs/tags/") || branch && valid("refs/heads/"),
            "Invalid {label} name: {name}"
        );
        Ok(name.to_owned())
    } else {
        let namespace = if branch { "heads" } else { "tags" };
        Ok(format!("refs/{namespace}/{name}"))
    }
}

impl Action {
    pub fn lifecycle(&self) -> Option<&Run> {
        match self {
            Self::Run(run) | Self::Resume(run) | Self::Retry { run, .. } if !run.dry_run => {
                Some(run)
            }
            _ => None,
        }
    }

    pub fn request(&self) -> Result<(&'static str, Value)> {
        Ok(match self {
            Self::Preflight { skip_index } => ("preflight", json!({"skipIndex":skip_index})),
            Self::Run(run) | Self::Resume(run) => {
                let name = if matches!(self, Self::Run(_)) {
                    "run"
                } else {
                    "resume"
                };
                (
                    name,
                    json!({"until":run.until.to_string(),"dryRun":run.dry_run}),
                )
            }
            Self::Retry {
                target,
                run,
                model,
                guidance,
            } => {
                let mut input = json!({"target":target,"until":run.until.to_string(),"dryRun":run.dry_run,"guidance":guidance});
                if let Some(model) = model {
                    input["model"] = json!(model);
                }
                ("retry", input)
            }
            Self::Undo { target, dry_run } => ("undo", json!({"target":target,"dryRun":dry_run})),
            Self::Rewind { checkpoint } => ("rewind", json!({"checkpoint":checkpoint})),
            Self::Replan {
                unit_id,
                reason,
                guidance,
            } => {
                let mut input = json!({"unitId":unit_id,"guidance":guidance});
                if let Some(reason) = reason {
                    input["reason"] = json!(reason);
                }
                ("replan", input)
            }
            Self::Guidance(guidance) => match guidance {
                Guidance::Add { text, unit, task } => {
                    let scope = if task.is_some() {
                        "task"
                    } else if unit.is_some() {
                        "unit"
                    } else {
                        "global"
                    };
                    (
                        "guidance",
                        json!({"scope":scope,"targetId":task.as_ref().or(unit.as_ref()),"body":text}),
                    )
                }
                Guidance::List { active } => ("guidance/list", json!({"active":active})),
                Guidance::Enable { id } | Guidance::Disable { id } => {
                    let active = matches!(guidance, Guidance::Enable { .. });
                    ("guidance/toggle", json!({"id":id,"active":active}))
                }
            },
            Self::Export {
                source,
                reference,
                tag,
                expect,
            } => {
                let reference = destination(reference.as_deref(), tag.as_deref())?;
                let mut input = json!({"source":source,"ref":reference});
                if let Some(expected) = expect {
                    input["expected"] = json!(expected);
                }
                ("export", input)
            }
            Self::Inspect { view, id } => {
                let input = match (view.as_deref(), id) {
                    (None, None) => json!({}),
                    (Some("attempt"), Some(id)) => json!({"view":"attempt","id":id.to_string()}),
                    (Some("attempt"), None) => bail!("Expected attempt <id>"),
                    (_, Some(_)) => bail!("Only inspect attempt accepts an ID"),
                    (
                        Some(
                            "units" | "tasks" | "guidance" | "checkpoints" | "cost" | "failures"
                            | "events" | "attempts",
                        ),
                        None,
                    ) => json!({"view":view}),
                    (Some(view), None) => bail!("Invalid inspection view: {view}"),
                };
                ("inspect", input)
            }
            Self::Report => ("report", json!({})),
        })
    }

    pub fn human(&self, data: &Value) -> String {
        if data["mode"] == "Dry-run" {
            let mut lines = vec![
                format!("Dry-run preview (until: {})", text(&data["until"])),
                format!("  Target:      {}", text(&data["target"])),
                format!("  Files:       {}", data["selectedFiles"]),
                format!(
                    "  Runtime:     {} (concurrency {})",
                    text(&data["runtime"]),
                    data["concurrency"]
                ),
            ];
            if let Some(status) = data["status"].as_str() {
                lines.push(format!("  Run status:  {status}"));
            }
            if let Some(undo) = data.get("undoPreview") {
                lines.push(undo_summary(undo, true));
            }
            return lines.join("\n");
        }
        match self {
            Self::Preflight { .. } => [
                "✓ Preflight passed".to_owned(),
                format!("  ✓ RAA           {}", text(&data["version"])),
                format!(
                    "  ✓ Git           {}{}",
                    text(&data["git"]["version"]),
                    if data["git"]["initializationRequired"] == true {
                        " (will init repo)"
                    } else {
                        ""
                    }
                ),
                format!(
                    "  ✓ Source        {} files · indexers: {}",
                    data["files"],
                    list(&data["indexers"])
                ),
                format!("  ✓ Target tools  {}", list(&data["commands"])),
                format!(
                    "  ✓ Confinement   {}",
                    text(&data["confinement"]["mechanism"])
                ),
                format!(
                    "  ✓ Runtime       {} ({})",
                    text(&data["agent"]["runtime"]),
                    text(&data["agent"]["version"])
                ),
            ]
            .join("\n"),
            Self::Run(_) => checkpoint("run", data),
            Self::Resume(_) => checkpoint("resume", data),
            Self::Retry { target, .. } => checkpoint(&format!("retry {target}"), data),
            Self::Export { reference, tag, .. } => {
                let name = reference.as_deref().or(tag.as_deref()).unwrap_or_default();
                checkpoint(&format!("export to {name}"), data)
            }
            Self::Undo { dry_run, .. } => undo_summary(data, *dry_run),
            Self::Rewind { .. } => {
                let mut result = format!(
                    "✓ Rewound head to {} ({:.10} → {:.10})",
                    text(&data["target"]),
                    text(&data["fromCommit"]),
                    text(&data["toCommit"])
                );
                if !rows(&data["discardedCheckpoints"]).is_empty() {
                    result.push_str(&format!(
                        "\n  Discarded:  {}",
                        list(&data["discardedCheckpoints"])
                    ));
                }
                with_archive(result, data)
            }
            Self::Replan { unit_id, .. } => {
                let units = rows(&data["units"]);
                let tasks: usize = units.iter().map(|unit| rows(&unit["tasks"]).len()).sum();
                format!(
                    "✓ Replanned unit {unit_id} ({} unit(s), {tasks} task(s))",
                    units.len()
                )
            }
            Self::Inspect { view, .. } => inspection(view.as_deref(), data),
            Self::Guidance(action) => {
                let change = match action {
                    Guidance::Enable { .. } => "enabled",
                    Guidance::Disable { .. } => "disabled",
                    Guidance::Add { .. } => "added",
                    Guidance::List { .. } => return inspection(Some("guidance"), data),
                };
                format!(
                    "✓ Guidance #{} {change} ({}): {}",
                    data["id"],
                    scope(data),
                    text(&data["body"])
                )
            }
            Self::Report => raa::observe::markdown(data),
        }
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("-")
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn list(value: &Value) -> String {
    if rows(value).is_empty() {
        return "none".to_owned();
    }
    rows(value).iter().map(text).collect::<Vec<_>>().join(", ")
}

fn scope(record: &Value) -> String {
    let scope = text(&record["scope"]);
    match record["targetId"].as_str() {
        Some(id) => format!("{scope}:{id}"),
        None => scope.to_owned(),
    }
}

fn checkpoint(action: &str, data: &Value) -> String {
    format!(
        "✓ {action} reached checkpoint {} (stage {}, commit {:.10})",
        text(&data["name"]),
        data["stage"],
        text(&data["commit"])
    )
}

fn target(data: &Value) -> String {
    if let Some(task) = data["taskId"].as_str() {
        format!("task:{task}")
    } else if let Some(unit) = data["unitId"].as_str() {
        format!("unit:{unit}")
    } else {
        text(&data["scope"]).to_owned()
    }
}

fn with_archive(mut result: String, data: &Value) -> String {
    if let Some(archive) = data["archiveRef"].as_str() {
        result.push_str(&format!("\n  Archived:   {archive}"));
    }
    result
}

fn undo_summary(data: &Value, preview: bool) -> String {
    let mut lines = vec![if preview {
        format!("Undo preview ({})", target(data))
    } else {
        format!(
            "✓ Undid {} (head {:.10})",
            target(data),
            text(&data["head"]["commit"])
        )
    }];
    for (label, field) in [
        ("Invalidated units", "invalidatedUnits"),
        ("Invalidated tasks", "invalidatedTasks"),
        ("Preserved units", "preservedUnits"),
        ("Preserved tasks", "preservedTasks"),
    ] {
        let items = &data[field];
        lines.push(format!(
            "  {label} ({}): {}",
            rows(items).len(),
            list(items)
        ));
    }
    let conflicts = rows(&data["conflictResolved"]).len();
    if conflicts != 0 {
        lines.push(format!("  Conflicts:  {conflicts} resolved"));
    }
    with_archive(lines.join("\n"), data)
}

fn cost(data: &Value) -> String {
    data["cost"]
        .as_f64()
        .map_or_else(|| "-".to_owned(), |v| format!("${v:.4}"))
}

fn duration(data: &Value) -> String {
    data["durationMs"]
        .as_f64()
        .map_or_else(|| "-".to_owned(), |v| format!("{:.1}s", v / 1000.0))
}

fn usage(totals: &Value) -> String {
    format!(
        "Calls:   {}\nTokens:  in {} · out {} · cache R {} / W {}\nCost:    {}",
        totals["calls"],
        totals["inputTokens"],
        totals["outputTokens"],
        totals["cacheRead"],
        totals["cacheWrite"],
        cost(totals)
    )
}

pub fn progress(data: &Value, url: Option<&str>) -> String {
    let summary = &data["summary"];
    let phase = data["live"]["phase"]
        .as_str()
        .or(summary["run"]["status"].as_str())
        .unwrap_or_else(|| text(&data["availability"]));
    let mut parts = vec![format!("[{phase}]")];
    for key in ["units", "tasks"] {
        let counts = &summary[key];
        if counts["total"].as_u64().is_some_and(|total| total > 0) {
            parts.push(format!("{key} {}/{}", counts["done"], counts["total"]));
        }
    }
    if summary["activeCount"].as_u64().is_some_and(|n| n > 0) {
        parts.push(format!("{} active", summary["activeCount"]));
    }
    if !summary["totals"]["cost"].is_null() {
        parts.push(cost(&summary["totals"]));
    }
    if let Some(url) = url {
        parts.push(url.to_owned());
    }
    parts.join(" · ")
}

fn snapshot(data: &Value) -> String {
    let run = &data["run"];
    if run.is_null() {
        return format!(
            "Status: {} (no migration run recorded)",
            text(&data["availability"])
        );
    }
    let status = if data["live"]["active"] == true {
        format!(
            "{} (live)",
            data["live"]["phase"].as_str().unwrap_or("running")
        )
    } else {
        text(&run["status"]).to_owned()
    };
    let setup = &data["setup"];
    let mut lines = vec![
        format!("RAA · {}", text(&run["name"])),
        format!("  Status:       {status}"),
        format!("  Head:         {:.12}", text(&run["headCommit"])),
        format!(
            "  Setup:        {} ({}/{})",
            text(&setup["status"]),
            setup["doneCount"],
            setup["totalCount"]
        ),
    ];
    for (label, key) in [("Units:", "units"), ("Tasks:", "tasks")] {
        let items = rows(&data[key]);
        let done = items.iter().filter(|item| item["status"] == "done").count();
        lines.push(format!("  {label:<14}{done}/{} done", items.len()));
    }
    lines.push(format!(
        "  Finalization: {}",
        text(&data["finalization"]["status"])
    ));
    let totals = &data["totals"];
    let tokens = totals["inputTokens"].as_u64().unwrap_or_default()
        + totals["outputTokens"].as_u64().unwrap_or_default();
    lines.push(format!(
        "  Usage:        {} calls · {tokens} tokens · {}",
        totals["calls"],
        cost(totals)
    ));
    if let Some(error) = run["error"].as_str() {
        lines.push(format!("  Error:        {error}"));
    }
    lines.join("\n")
}

fn attempt(data: &Value) -> String {
    let mut lines = vec![
        format!(
            "Attempt #{} · {} [{}]",
            data["id"],
            text(&data["kind"]),
            text(&data["status"])
        ),
        format!("  Target:   {}", target(data)),
        format!(
            "  Role:     {} ({})",
            text(&data["role"]),
            text(&data["model"])
        ),
        format!("  Duration: {}", duration(data)),
        format!("  Result:   {:.12}", text(&data["resultCommit"])),
        format!("  Cost:     {}", cost(data)),
    ];
    if let Some(summary) = data["summary"].as_str() {
        lines.push(format!("  Summary:  {summary}"));
    }
    let checks = rows(&data["checks"]);
    if !checks.is_empty() {
        let checks = checks
            .iter()
            .map(|c| {
                format!(
                    "{}:{}",
                    text(&c["name"]),
                    if c["passed"] == true { "pass" } else { "fail" }
                )
            })
            .collect::<Vec<_>>();
        lines.push(format!("  Checks:   {}", checks.join(", ")));
    }
    let findings = rows(&data["findings"]).len();
    if findings > 0 {
        lines.push(format!("  Findings: {findings}"));
    }
    if let Some(detail) = data["diagnostics"].as_str() {
        lines.push(format!("  Diagnostics:\n{detail}"));
    }
    lines.join("\n")
}

fn inspection(view: Option<&str>, data: &Value) -> String {
    let view = match view {
        None => return snapshot(data),
        Some("attempt") => return attempt(data),
        Some("cost") => return usage(data),
        Some(view) => view,
    };
    if rows(data).is_empty() {
        return format!("No {view} recorded.");
    }
    rows(data)
        .iter()
        .map(|row| {
            let status = text(&row["status"]);
            let id = &row["id"];
            match view {
                "guidance" => format!(
                    "#{id} [{}] ({}) {}",
                    if row["active"] == true {
                        "active"
                    } else {
                        "disabled"
                    },
                    scope(row),
                    text(&row["body"])
                ),
                "units" => format!(
                    "{} [{status}] root={} merged={:.8}{} repairs={} reviews={}",
                    text(id),
                    text(&row["root"]),
                    text(&row["mergedCommit"]),
                    if row["needsReverify"] == true {
                        " (needs-reverify)"
                    } else {
                        ""
                    },
                    row["repairAttempts"],
                    row["reviewRounds"]
                ),
                "tasks" => format!(
                    "{} [{status}] ({}) commit={:.8} attempts={} · {}",
                    text(id),
                    text(&row["unitId"]),
                    text(&row["commitSha"]),
                    row["attempts"],
                    text(&row["description"])
                ),
                "checkpoints" => format!(
                    "{} (stage {}) {:.12}",
                    text(&row["name"]),
                    row["stage"],
                    text(&row["commit"])
                ),
                "attempts" | "failures" => format!(
                    "#{id} [{status}] {} {} ({}) {} {} · {}",
                    text(&row["kind"]),
                    target(row),
                    text(&row["model"]),
                    duration(row),
                    cost(row),
                    text(&row["summary"])
                ),
                "events" => with_archive(
                    format!(
                        "#{id} {} {} ({:.8} → {:.8})",
                        text(&row["kind"]),
                        text(&row["target"]),
                        text(&row["fromCommit"]),
                        text(&row["toCommit"])
                    ),
                    row,
                ),
                _ => unreachable!(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_routes_ordered_guidance_without_forwarding_ui_flags() -> Result<()> {
        let cli = Cli::try_parse_from([
            "raa",
            "retry",
            "task:a",
            "--guidance",
            "first",
            "--model",
            "alternate",
            "--guidance",
            "second",
            "--until",
            "plan",
            "--ui",
            "--ui-port",
            "1234",
            "--json",
        ])?;
        let Command::Backend(action) = cli.command else {
            bail!("Expected migration command")
        };
        assert!(cli.json);
        assert_eq!(action.lifecycle().map(|run| run.ui_port), Some(1234));
        let (name, request) = action.request()?;
        assert_eq!(name, "retry");
        assert_eq!(
            request,
            json!({"target":"task:a","model":"alternate","guidance":["first","second"],"until":"plan","dryRun":false})
        );
        Ok(())
    }

    #[test]
    fn progress_uses_live_phase_and_reports_work_without_exposing_private_data() {
        let summary = json!({
            "live":{"phase":"planning"},
            "summary":{"run":{"status":"paused"},"units":{"done":1,"total":2},
                       "tasks":{"done":2,"total":4},"totals":{"cost":0.5},"activeCount":1}
        });
        assert_eq!(
            progress(&summary, Some("http://127.0.0.1:1234")),
            "[planning] · units 1/2 · tasks 2/4 · 1 active · $0.5000 · http://127.0.0.1:1234"
        );
    }
}

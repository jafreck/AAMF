use super::read_model;
use crate::{config::Spec, domain::valid_id};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write};
use tempfile::NamedTempFile;

fn select(summary: &Value, list: &str, fields: &[&str]) -> Result<Vec<Value>> {
    let rows = summary[list]
        .as_array()
        .context("Expected summary records")?;
    Ok(rows
        .iter()
        .map(|row| {
            let mut record = json!({});
            for field in fields {
                record[*field] = row[*field].clone();
            }
            record
        })
        .collect())
}

pub fn report(spec: &Spec) -> Result<Value> {
    let summary = read_model::required_summary(spec)?;
    let run = &summary["run"];
    Ok(json!({
        "runId":run["id"], "name":run["name"], "status":run["status"],
        "headCommit":run["headCommit"], "error":run["error"], "units":summary["units"],
        "tasks":summary["tasks"], "totals":summary["totals"],
        "checkpoints":select(&summary,"checkpoints",&["name","stage","commit"])?,
        "activeGuidance":select(&summary,"activeGuidance",&["id","scope","targetId","body"])?,
        "recentEvents":select(&summary,"recentEvents",&["id","kind","target","createdAt"])?
    }))
}

fn counts(label: &str, counts: &Value) -> String {
    format!(
        "- **{label}:** {}/{} done ({} in progress, {} paused, {} failed, {} pending)",
        counts["done"],
        counts["total"],
        counts["inProgress"],
        counts["paused"],
        counts["failed"],
        counts["pending"]
    )
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn render(report: &Value) -> Result<String> {
    let totals = &report["totals"];
    let cost = totals["cost"]
        .as_f64()
        .map(|n| format!("${n:.4}"))
        .unwrap_or_else(|| "-".into());
    let mut lines = vec![
        format!("# Migration Report: {}", text(&report["name"])),
        String::new(),
        format!("- **Run ID:** `{}`", text(&report["runId"])),
        format!("- **Status:** `{}`", text(&report["status"])),
        format!(
            "- **Head Commit:** `{}`",
            report["headCommit"].as_str().unwrap_or("none")
        ),
        counts("Units", &report["units"]),
        counts("Tasks", &report["tasks"]),
        format!(
            "- **Agent Calls:** {} ({} in / {} out, {cost})",
            totals["calls"], totals["inputTokens"], totals["outputTokens"]
        ),
    ];
    let error = text(&report["error"]);
    if !error.is_empty() {
        let length = error.split(|c| c != '`').map(str::len).max().unwrap_or(0);
        let fence = "`".repeat(3.max(length + 1));
        lines.extend(["\n## Error\n".into(), fence.clone(), error.into(), fence]);
    }
    if let Some(rows) = report["checkpoints"].as_array().filter(|r| !r.is_empty()) {
        lines.push("\n## Checkpoints".into());
        for cp in rows {
            lines.push(format!(
                "- `{}` (stage {}): `{}`",
                text(&cp["name"]),
                cp["stage"],
                text(&cp["commit"]).chars().take(12).collect::<String>()
            ));
        }
    }
    if let Some(rows) = report["activeGuidance"]
        .as_array()
        .filter(|r| !r.is_empty())
    {
        lines.push("\n## Active Guidance".into());
        for g in rows {
            let mut label = text(&g["scope"]).to_owned();
            if let Some(id) = g["targetId"].as_str() {
                label.push(':');
                label.push_str(id);
            }
            lines.push(format!("- [#{} {label}] {}", g["id"], text(&g["body"])));
        }
    }
    if let Some(rows) = report["recentEvents"].as_array().filter(|r| !r.is_empty()) {
        lines.push("\n## Recent Events".into());
        let db = rusqlite::Connection::open_in_memory()?;
        let mut format_time =
            db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ? / 1000.0, 'unixepoch')")?;
        for event in rows {
            let target = event["target"]
                .as_str()
                .map(|v| format!(" ({v})"))
                .unwrap_or_default();
            let ms = event["createdAt"].as_i64().context("Invalid event time")?;
            let time: String = format_time.query_row([ms], |r| r.get(0))?;
            lines.push(format!(
                "- [#{}] `{}`{target} at {time}",
                event["id"],
                text(&event["kind"])
            ));
        }
    }
    Ok(format!("{}\n", lines.join("\n")))
}

pub fn markdown(report: &Value) -> String {
    render(report).unwrap_or_else(|e| format!("Cannot format migration report: {e}\n"))
}

pub fn write_reports(spec: &Spec, session: &str) -> Result<()> {
    ensure!(valid_id(session), "Invalid session ID");
    let data = report(spec)?;
    let directory = spec.state_dir.join("reports");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&directory)?;
    ensure!(
        directory.symlink_metadata()?.is_dir(),
        "Invalid reports directory"
    );
    for (ext, content) in [
        ("json", serde_json::to_string_pretty(&data)?),
        ("md", render(&data)?),
    ] {
        let mut file = NamedTempFile::new_in(&directory)?;
        file.write_all(content.as_bytes())?;
        file.as_file().sync_all()?;
        file.persist(directory.join(format!("{session}.{ext}")))?;
    }
    Ok(())
}

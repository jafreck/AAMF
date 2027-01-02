use super::{Store, now};
use anyhow::{Result, ensure};
use rusqlite::{params, types::Null};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Details {
    model: Option<String>,
    prompt_hash: Option<String>,
    result_commit: Option<String>,
    summary: Option<String>,
    diagnostics: Option<String>,
    findings: Option<Vec<Value>>,
    checks: Option<Vec<Value>>,
    duration_ms: Option<u64>,
    usage: Option<Usage>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    cost: Option<f64>,
}

impl Store {
    pub fn settle(&self, id: i64, model: &str, prompt_hash: &str, usage: &Value) -> Result<()> {
        let usage: Option<Usage> = serde_json::from_value(usage.clone())?;
        let usage = usage.unwrap_or_default();
        self.write(|tx| {
            let changed = tx.execute(
                "UPDATE attempts SET model = ?, prompt_hash = ?, input_tokens = ?, output_tokens = ?,
                 cache_read = ?, cache_write = ?, cost = ?
                 WHERE id = ? AND session_id = ? AND status = 'running'",
                params![model, prompt_hash, usage.input, usage.output, usage.cache_read,
                    usage.cache_write, usage.cost, id, self.session],
            )?;
            ensure!(changed == 1, "No running attempt {id} in this session");
            Ok(())
        })
    }

    pub fn start(
        &self,
        kind: &str,
        role: Option<&str>,
        unit: Option<&str>,
        task: Option<&str>,
        base: &str,
    ) -> Result<i64> {
        self.write(|tx| {
            let scope = match (unit, kind) {
                (Some(_), _) => "unit",
                (_, "plan" | "scaffold") => "setup",
                (_, "check" | "repair")
                    if !tx
                        .prepare("SELECT 1 FROM checkpoints WHERE name = 'skeleton'")?
                        .exists([])? =>
                {
                    "setup"
                }
                _ => "finalization",
            };
            tx.execute(
                include_str!("../../../../src/state/sql/insert-attempt.sql"),
                params![
                    self.session,
                    unit,
                    task,
                    scope,
                    kind,
                    role,
                    Null,
                    Null,
                    base,
                    now()?
                ],
            )?;
            Ok(tx.last_insert_rowid())
        })
    }

    pub fn end(&self, id: i64, status: &str, details: &Value) -> Result<()> {
        ensure!(status != "running", "Expected a terminal attempt status");
        let data: Details = serde_json::from_value(details.clone())?;
        let findings = data
            .findings
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let checks = data
            .checks
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        self.write(|tx| {
            let changed = tx.execute(
                "UPDATE attempts SET model = coalesce(?, model), prompt_hash = coalesce(?, prompt_hash)
                 WHERE id = ? AND session_id = ? AND status = 'running'",
                params![data.model, data.prompt_hash, id, self.session],
            )?;
            ensure!(changed == 1, "No running attempt {id} in this session");
            let usage = match data.usage {
                Some(usage) => usage,
                None => tx.query_row(
                    "SELECT input_tokens, output_tokens, cache_read, cache_write, cost FROM attempts WHERE id = ?",
                    [id], |r| Ok(Usage {
                        input: r.get(0)?, output: r.get(1)?, cache_read: r.get(2)?, cache_write: r.get(3)?, cost: r.get(4)?,
                    }),
                )?,
            };
            let time = now()?;
            tx.execute(
                include_str!("../../../../src/state/sql/finish-attempt.sql"),
                params![status, data.result_commit, data.summary, data.diagnostics, findings, checks,
                    usage.input, usage.output, usage.cache_read, usage.cache_write, usage.cost, data.duration_ms, time, time, id],
            )?;
            Ok(())
        })
    }

    pub fn tokens(&self) -> Result<u64> {
        self.read(|db| {
            Ok(db.query_row(
                "SELECT coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) FROM attempts",
                [], |r| r.get(0),
            )?)
        })
    }
}

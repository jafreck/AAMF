use super::{
    read_model::{self, Totals, Unit, omit},
    stages,
};
use crate::config::Spec;
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
struct Progress {
    total: usize,
    done: usize,
    attempts: usize,
    cost: Option<f64>,
}

pub(super) fn snapshot(spec: &Spec) -> Result<(Value, Vec<Unit>)> {
    let obs = read_model::facts(spec)?;
    let Some(facts) = obs.data else {
        let oracle = spec.target.oracle.is_some();
        return Ok((
            json!({
                "availability":obs.availability, "marker":null, "run":null, "live":obs.live,
                "setup":{"status":"pending","doneCount":0,"totalCount":0,"repairCount":0,
                    "cost":null,"steps":[],"attemptIds":[]},
                "finalization":{"status":"pending","oracleConfigured":oracle,
                    "reviewConfigured":spec.checks.review != crate::config::Review::None,
                    "oracleStatus":oracle.then_some("pending"), "latestChecks":[], "repairCount":0,
                    "reviewCount":0,"cost":null,"checkpointCommit":null,"steps":[],"attemptIds":[]},
                "units":[],"tasks":[],"guidance":[],"attempts":[],"checkpoints":[],"events":[],"totals":Totals::default()
            }),
            vec![],
        ));
    };
    let mut progress = HashMap::<&str, Progress>::new();
    let mut tasks = Vec::with_capacity(facts.tasks.len());
    for task in &facts.tasks {
        let stats = progress.entry(&task.unit_id).or_default();
        stats.total += 1;
        stats.done += usize::from(task.status == "done");
        tasks.push(omit(
            task,
            &["ranges", "estimatedLines", "orderIndex", "updatedAt"],
        )?);
    }
    for attempt in &facts.attempts {
        if let Some(id) = &attempt.unit_id {
            let stats = progress.entry(id).or_default();
            stats.attempts += 1;
            if let Some(cost) = attempt.cost {
                *stats.cost.get_or_insert(0.0) += cost;
            }
        }
    }
    let mut units = Vec::with_capacity(facts.units.len());
    let mut pending = 0;
    for unit in &facts.units {
        let stats = progress.remove(unit.id.as_str()).unwrap_or_default();
        let jit = stats.total == 0 && unit.status == "pending";
        pending += usize::from(jit);
        let mut item = omit(unit, &["ranges", "orderIndex", "updatedAt"])?;
        item["taskTotal"] = json!(stats.total);
        item["taskDone"] = json!(stats.done);
        item["attemptCount"] = json!(stats.attempts);
        item["cost"] = json!(stats.cost);
        item["jitPending"] = json!(jit);
        units.push(item);
    }
    let setup = stages::setup(&facts, &obs.live, pending);
    let finalization = stages::finalization(spec, &facts, &obs.live);
    let mut snapshot = json!({
        "availability":"ready", "marker":facts.marker, "run":facts.run, "live":obs.live,
        "attempts":facts.attempts, "checkpoints":facts.checkpoints, "totals":facts.totals
    });
    snapshot["setup"] = setup;
    snapshot["finalization"] = finalization;
    snapshot["units"] = Value::Array(units);
    snapshot["tasks"] = Value::Array(tasks);
    snapshot["guidance"] = Value::Array(facts.guidance);
    snapshot["events"] = Value::Array(facts.events);
    Ok((snapshot, facts.units))
}

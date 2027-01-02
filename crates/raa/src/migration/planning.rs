use super::{Engine, Scope, check_cancel, knowledge, recovery};
use crate::domain::{Plan, Unit, paths_overlap};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

impl Engine {
    pub(super) async fn initial_plan(&self, head: &str) -> Result<Plan> {
        let source = &self.source;
        let inline = source.can_inline_tasks();
        let mut details = json!({"canInlineTasks":inline,"entryPoints":self.spec.source.entry_points,
            "maxUnitFiles":self.spec.planning.max_unit_files,"maxUnitLines":self.spec.planning.max_unit_lines});
        if inline {
            details["sourceFiles"] = json!(source.files);
        } else {
            details["totalFiles"] = json!(source.files.len());
        }
        let mut payload = json!({"sourceContext":source.overview()?,"details":details});
        for attempt in 0..=self.spec.budgets.max_repair_attempts {
            let (response, _) = self
                .invoke(
                    Scope::default(),
                    "plan",
                    head,
                    attempt + 1,
                    payload.clone(),
                    &self.cancel,
                )
                .await?;
            let result = (|| -> Result<Plan> {
                ensure!(
                    response["status"] == "pass",
                    "Planner failed: {}",
                    response["summary"]
                );
                let mut plan: Plan = serde_json::from_value(response["plan"].clone())?;
                ensure!(
                    inline || plan.units.iter().all(|u| u.tasks.is_empty()),
                    "Plan units only; tasks must be planned just in time"
                );
                knowledge::validate(&self.spec, source, &mut plan)?;
                Ok(plan)
            })();
            match result {
                Ok(plan) => return Ok(plan),
                Err(e) => payload["previousError"] = json!(e.to_string()),
            }
        }
        Err(self.exhausted(format!("Planning failed: {}", payload["previousError"])))
    }

    pub(super) async fn expand(
        &self,
        unit: &Unit,
        weight: u32,
        cancel: &CancellationToken,
    ) -> Result<Unit> {
        let head = self.head()?;
        let source = &self.source;
        let files = self
            .git
            .files(&head)?
            .into_iter()
            .filter(|p| !p.contains('/') || paths_overlap(p, &unit.root))
            .take(500)
            .collect::<Vec<_>>();
        let mut payload = json!({"sourceContext":source.unit_context(unit)?,
            "details":{"targetFiles":files,"taskIdPrefixHint":format!("{}-",unit.id)}});
        for attempt in 0..=self.spec.budgets.max_repair_attempts {
            let plan = self.plan()?;
            let ids = plan
                .units
                .iter()
                .flat_map(|u| std::iter::once(&u.id).chain(u.tasks.iter().map(|t| &t.id)))
                .collect::<Vec<_>>();
            if ids.len() <= 200 {
                payload["details"]["reservedTaskIds"] = json!(ids);
            } else {
                payload["details"]["reservedTaskIdCount"] = json!(ids.len());
            }
            let (response, _) = self
                .invoke(
                    Scope::unit(unit, weight),
                    "plan-unit",
                    &head,
                    attempt + 1,
                    payload.clone(),
                    cancel,
                )
                .await?;
            let result = (|| -> Result<Unit> {
                ensure!(
                    response["status"] == "pass",
                    "Unit planning failed: {}",
                    response["summary"]
                );
                let mut updated = self.plan()?;
                let tasks = serde_json::from_value(response["tasks"].clone())?;
                let skips = response
                    .get("skippedSources")
                    .map(|v| serde_json::from_value(v.clone()))
                    .transpose()?
                    .unwrap_or_default();
                knowledge::expand_unit(&self.spec, source, &mut updated, &unit.id, tasks, skips)?;
                let next = updated
                    .units
                    .into_iter()
                    .find(|u| u.id == unit.id)
                    .context("Missing unit")?;
                ensure!(!next.tasks.is_empty(), "Empty unit plan");
                self.store
                    .save_tasks_with_skips(&next, &updated.skipped_sources)?;
                Ok(next)
            })();
            match result {
                Ok(next) => return Ok(next),
                Err(e) => payload["previousError"] = json!(e.to_string()),
            }
        }
        Err(self.exhausted(format!(
            "Unit planning failed for {}: {}",
            unit.id, payload["previousError"]
        )))
    }

    pub(super) async fn replan(&self, id: &str, reason: &str) -> Result<Plan> {
        ensure!(
            self.store.replan_count()? < self.spec.budgets.max_replans,
            "Replan budget exhausted"
        );
        let plan = self.plan()?;
        let unit = plan
            .units
            .iter()
            .find(|u| u.id == id)
            .context("Unknown unit")?;
        let states = plan
            .units
            .iter()
            .map(|u| Ok((u.id.clone(), self.store.unit(&u.id)?)))
            .collect::<Result<serde_json::Map<String, Value>>>()?;
        ensure!(
            states[id]["status"] != "done",
            "Undo the completed unit before replanning"
        );
        let head = self.head()?;
        let attempts = crate::observe::inspect(&self.spec, Some("attempts"), None)?;
        let recent = attempts
            .as_array()
            .context("Missing attempt list")?
            .iter()
            .rev()
            .filter(|a| a["unitId"] == id)
            .take(10)
            .collect::<Vec<_>>();
        let mut payload = json!({"details":{"reason":reason,"currentPlan":plan,"unitStates":states,"recentAttempts":recent,
            "targetFiles":self.git.files(&head)?.into_iter().take(500).collect::<Vec<_>>()},
            "sourceContext":self.source.unit_context(unit)?});
        let locked = states
            .iter()
            .filter(|(_, s)| s["status"] == "done")
            .map(|(id, _)| id.clone())
            .collect();
        for attempt in 0..=self.spec.budgets.max_repair_attempts {
            let (response, _) = self
                .invoke(
                    Scope::unit(unit, 1),
                    "replan",
                    &head,
                    attempt + 1,
                    payload.clone(),
                    &self.cancel,
                )
                .await?;
            let proposed = (|| -> Result<Plan> {
                ensure!(
                    response["status"] == "pass",
                    "Replan failed: {}",
                    response["summary"]
                );
                let patch = serde_json::from_value(response["planPatch"].clone())?;
                let mut next = recovery::patch(&self.store, &plan, patch)?;
                knowledge::validate_locked(&self.spec, &self.source, &mut next, &locked)?;
                Ok(next)
            })();
            match proposed {
                Ok(next) => {
                    check_cancel(&self.cancel)?;
                    let preserved = recovery::preserved(&plan, &next, &locked)?;
                    self.store
                        .write(|tx| crate::state::apply_plan(tx, &next, &preserved))?;
                    self.git.reconcile(&self.store.refs()?)?;
                    self.store.event("replan", id, &json!({"reason":reason}))?;
                    return Ok(next);
                }
                Err(e) => payload["previousError"] = json!(e.to_string()),
            }
        }
        bail!("Replan failed: {}", payload["previousError"])
    }
}

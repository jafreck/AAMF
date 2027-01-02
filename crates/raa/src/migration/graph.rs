use super::{Budget, CommitQueue, Engine, Paused, Replan, Scope, check_cancel, publish};
use crate::{
    backend::Cancelled,
    config::OnExhausted,
    domain::{Plan, Unit, paths_overlap},
};
use anyhow::{Context, Result, ensure};
use cadre::{Graph, RunOptions};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

type Tails = BTreeMap<String, u32>;

#[derive(Default)]
struct Pass {
    failure: Mutex<Option<anyhow::Error>>,
}

impl Pass {
    fn stopped(&self) -> bool {
        self.failure.lock().expect("pass poisoned").is_some()
    }

    fn fail(&self, error: anyhow::Error) {
        let rank = |e: &anyhow::Error| {
            if e.is::<Paused>() {
                0
            } else if e.is::<Replan>() {
                1
            } else {
                2
            }
        };
        let mut failure = self.failure.lock().expect("pass poisoned");
        if failure
            .as_ref()
            .is_none_or(|prior| rank(&error) > rank(prior))
        {
            *failure = Some(error);
        }
    }

    fn outcome(&self) -> Result<()> {
        match self.failure.lock().expect("pass poisoned").take() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

fn weight(unit: &Unit) -> Result<u32> {
    if unit.tasks.is_empty() {
        return Ok(unit.source_lines.max(1));
    }
    unit.tasks.iter().try_fold(0u32, |sum, task| {
        sum.checked_add(task.estimated_lines.unwrap_or(1))
            .context("Unit weight overflow")
    })
}

fn edges(
    graph: &mut Graph,
    handles: &BTreeMap<String, cadre::Task<()>>,
    id: &str,
    deps: &[String],
) {
    for dep in deps {
        if let Some(&prereq) = handles.get(dep) {
            graph.depends_on(handles[id], prereq);
        }
    }
}

fn tail(ctx: &cadre::Context) -> cadre::Result<u32> {
    let attempt = ctx.attempt();
    attempt
        .context::<Tails>()
        .and_then(|m| m.get(&attempt.task))
        .copied()
        .ok_or_else(|| cadre::Error::Graph("Missing critical path weight".into()))
}

fn overlaps(plan: &Plan, unit: &Unit, concurrent: &[String], merged: &[String]) -> bool {
    concurrent.iter().any(|path| {
        merged.contains(path)
            || paths_overlap(&unit.root, path)
            || !plan.units.iter().any(|other| {
                other.id != unit.id
                    && other.root != "."
                    && !unit.depends_on.contains(&other.id)
                    && paths_overlap(&other.root, path)
            })
    })
}

impl Engine {
    pub(super) async fn units(self: &Arc<Self>, until: Option<&str>) -> Result<()> {
        loop {
            check_cancel(&self.cancel)?;
            let plan = self.plan()?;
            let mut analysis = Graph::new();
            let mut handles = BTreeMap::new();
            for unit in &plan.units {
                let h = analysis.task(&unit.id, |_| async { Ok(()) });
                analysis.weight(h, weight(unit)?);
                handles.insert(unit.id.clone(), h);
            }
            for unit in &plan.units {
                edges(&mut analysis, &handles, &unit.id, &unit.depends_on);
            }
            let metrics = self.session.plan(&analysis).await?;
            let units: BTreeMap<_, _> = plan.units.iter().map(|u| (u.id.as_str(), u)).collect();
            let mut selected = BTreeSet::new();
            if let Some(stop) = until {
                ensure!(units.contains_key(stop), "Unknown stop unit {stop}");
                selected.insert(stop);
                for id in metrics.order.iter().rev() {
                    if selected.contains(id.as_str()) {
                        selected.extend(units[id.as_str()].depends_on.iter().map(String::as_str));
                    }
                }
            }
            let mut graph = Graph::new();
            let pass = Arc::new(Pass::default());
            let cancel = self.cancel.child_token();
            handles.clear();
            for unit in &plan.units {
                if until.is_some() && !selected.contains(unit.id.as_str()) {
                    continue;
                }
                let row = self.store.unit(&unit.id)?;
                if row["status"] == "done"
                    && row["needsReverify"] != true
                    && self
                        .store
                        .checkpoint(&format!("unit:{}", unit.id))?
                        .is_some()
                {
                    continue;
                }
                let engine = Arc::downgrade(self);
                let active = unit.clone();
                let token = cancel.clone();
                let status = pass.clone();
                let h = graph.task(&unit.id, move |ctx| {
                    let (unit, pass, cancel) = (active.clone(), status.clone(), token.clone());
                    let engine = engine.upgrade();
                    async move {
                        let engine = engine.ok_or(cadre::Error::Closed)?;
                        if pass.stopped() || cancel.is_cancelled() {
                            return Ok(());
                        }
                        let weight = tail(&ctx)?;
                        if let Err(error) = engine.unit(&unit, weight, &cancel).await {
                            let pause = error.is::<Paused>();
                            let replan = error.is::<Replan>();
                            let continuing = engine.spec.budgets.on_exhausted
                                == OnExhausted::Continue
                                && !error.is::<Budget>()
                                && !replan
                                && !pause
                                && !cancel.is_cancelled();
                            let state = if pause
                                || replan
                                || error.is::<Budget>()
                                || error.is::<Cancelled>()
                            {
                                "paused"
                            } else {
                                "failed"
                            };
                            if let Err(e) = engine.store.set_unit(&unit.id, state, None, None) {
                                pass.fail(e);
                                cancel.cancel();
                            } else if !continuing && !error.is::<Cancelled>() {
                                pass.fail(error);
                                if !pause {
                                    cancel.cancel();
                                }
                            }
                        }
                        Ok(())
                    }
                });
                graph.lane(h, "unit").weight(h, weight(unit)?);
                handles.insert(unit.id.clone(), h);
            }
            if handles.is_empty() {
                return Ok(());
            }
            for unit in &plan.units {
                if handles.contains_key(&unit.id) {
                    edges(&mut graph, &handles, &unit.id, &unit.depends_on);
                }
            }
            self.session
                .start_with(&graph, RunOptions::default().context(metrics.tails))
                .await?
                .result()
                .await?;
            check_cancel(&self.cancel)?;
            if let Err(error) = pass.outcome() {
                if let Some(replan) = error.downcast_ref::<Replan>() {
                    self.replan(&replan.unit, &replan.reason).await?;
                    continue;
                }
                return Err(error);
            }
            let mut failed = Vec::new();
            for id in handles.keys() {
                if self.store.unit(id)?["status"] != "done" {
                    failed.push(id.as_str());
                }
            }
            ensure!(
                failed.is_empty(),
                "Migration failed for units: {}",
                failed.join(", ")
            );
            return Ok(());
        }
    }

    async fn unit(
        self: &Arc<Self>,
        unit: &Unit,
        priority: u32,
        cancel: &CancellationToken,
    ) -> Result<()> {
        for dep in &unit.depends_on {
            ensure!(
                self.store.unit(dep)?["status"] == "done",
                "Unit {} blocked by {dep}",
                unit.id
            );
        }
        let row = self.store.unit(&unit.id)?;
        let name = format!("unit:{}", unit.id);
        if row["needsReverify"] == true {
            let _guard = self.main.enter(cancel).await?;
            let head = self.head()?;
            let checked = self
                .verify(
                    Scope::unit(unit, priority),
                    "post-merge",
                    &head,
                    head.clone(),
                    cancel,
                )
                .await?;
            return publish(&self.store, &self.git, &name, &checked);
        }
        self.store.set_unit(&unit.id, "running", None, None)?;
        let downstream = priority
            .checked_sub(weight(unit)?)
            .context("Invalid critical path weight")?;
        let expanded;
        let unit = if unit.tasks.is_empty() {
            expanded = self.expand(unit, priority, cancel).await?;
            &expanded
        } else {
            unit
        };
        let fork = match (row["baseCommit"].as_str(), row["branchCommit"].as_str()) {
            (Some(base), Some(_)) => base.to_owned(),
            _ => {
                let head = self.head()?;
                self.record_branch(&unit.id, &head, "running", Some(&head))?;
                head
            }
        };
        self.tasks(unit, downstream, cancel).await?;
        let tip = self.branch_tip(unit)?;
        let scope = Scope::unit(unit, priority);
        let checked = self.verify(scope, "unit", &fork, tip, cancel).await?;
        self.merge_head(scope, &fork, &checked, cancel).await
    }

    fn branch_tip(&self, unit: &Unit) -> Result<String> {
        self.store.unit(&unit.id)?["branchCommit"]
            .as_str()
            .map(str::to_owned)
            .context("Missing unit branch")
    }

    async fn tasks(
        self: &Arc<Self>,
        unit: &Unit,
        downstream: u32,
        outer: &CancellationToken,
    ) -> Result<()> {
        let queue = Arc::new(CommitQueue::default());
        let pass = Arc::new(Pass::default());
        let cancel = outer.child_token();
        let mut graph = Graph::new();
        let mut handles = BTreeMap::new();
        let parents: BTreeSet<_> = unit.tasks.iter().flat_map(|t| &t.depends_on).collect();
        let shared = Arc::new(unit.clone());
        for (index, task) in unit.tasks.iter().enumerate() {
            let engine = Arc::downgrade(self);
            let (active, status, token, branch) =
                (shared.clone(), pass.clone(), cancel.clone(), queue.clone());
            let h = graph.task(&task.id, move |ctx| {
                let engine = engine.upgrade();
                let (unit, pass, cancel, queue) = (
                    active.clone(),
                    status.clone(),
                    token.clone(),
                    branch.clone(),
                );
                async move {
                    let engine = engine.ok_or(cadre::Error::Closed)?;
                    if cancel.is_cancelled() {
                        return Ok(());
                    }
                    let task = &unit.tasks[index];
                    let scope = Scope {
                        unit: Some(&unit),
                        task: Some(task),
                        weight: tail(&ctx)?,
                    };
                    if let Err(error) = engine.task(scope, &queue, &cancel).await {
                        let state = if error.is::<Paused>()
                            || error.is::<Replan>()
                            || error.is::<Budget>()
                            || error.is::<Cancelled>()
                        {
                            "paused"
                        } else {
                            "failed"
                        };
                        if !error.is::<Cancelled>() {
                            pass.fail(error);
                        }
                        cancel.cancel();
                        if let Err(e) = engine.store.set_task(&task.id, state, None, None) {
                            pass.fail(e);
                        }
                    }
                    Ok(())
                }
            });
            let extra = if parents.contains(&task.id) {
                0
            } else {
                downstream
            };
            let weight = task
                .estimated_lines
                .unwrap_or(1)
                .checked_add(extra)
                .context("Task weight overflow")?;
            graph.lane(h, "task").weight(h, weight);
            handles.insert(task.id.clone(), h);
        }
        for task in &unit.tasks {
            edges(&mut graph, &handles, &task.id, &task.depends_on);
        }
        let metrics = self.session.plan(&graph).await?;
        self.session
            .start_with(&graph, RunOptions::default().context(metrics.tails))
            .await?
            .result()
            .await?;
        pass.outcome()?;
        check_cancel(outer)
    }

    async fn task(
        &self,
        scope: Scope<'_>,
        queue: &CommitQueue,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let unit = scope.unit.context("Missing unit")?;
        let task = scope.task.context("Missing task")?;
        if self.store.task(&task.id)?["status"] == "done" {
            return Ok(());
        }
        let _paths = self.locks.acquire(&task.paths, cancel).await?;
        let base = self.branch_tip(unit)?;
        let payload = json!({"scope":task.paths,"sourceContext":self.source.context(&task.sources,&task.ranges)?});
        let candidate = self.edit(scope, "task", &base, payload, cancel).await?;
        let checked = self.verify(scope, "task", &base, candidate, cancel).await?;
        let _guard = queue.enter(cancel).await?;
        let tip = self.branch_tip(unit)?;
        let oid = self.merge(scope, &base, &tip, &checked, cancel).await?;
        check_cancel(cancel)?;
        self.git.set_ref(&format!("units/{}", unit.id), &oid)?;
        self.store
            .set_task_tip(&task.id, &oid, &self.git.tree(&oid)?)
    }

    async fn merge(
        &self,
        scope: Scope<'_>,
        base: &str,
        ours: &str,
        theirs: &str,
        cancel: &CancellationToken,
    ) -> Result<String> {
        let kind = if scope.task.is_some() {
            "task"
        } else {
            "merge"
        };
        let message = self.message(scope, kind, None);
        let (candidate, conflicts) = self.git.merge(base, ours, theirs, &message)?;
        if conflicts.is_empty() {
            return Ok(candidate);
        }
        let fixed = self.conflict(scope, &candidate, &conflicts, cancel).await?;
        self.git.commit_tree(
            &self.git.tree(&fixed)?,
            ours,
            &self.message(scope, "conflict", None),
        )
    }

    async fn merge_head(
        &self,
        scope: Scope<'_>,
        fork: &str,
        tip: &str,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let unit = scope.unit.context("Missing unit")?;
        let plan = self.plan()?;
        let (mut base, mut candidate) = (fork.to_owned(), tip.to_owned());
        for round in 0..=2 {
            let guard = self.main.enter(cancel).await?;
            let head = self.head()?;
            let id = self
                .store
                .start("merge", None, Some(&unit.id), None, &head)?;
            let result = async {
                let mut oid = self.merge(scope, &base, &head, &candidate, cancel).await?;
                let changed = self.git.changed(&head, &oid)?;
                let check = overlaps(&plan, unit, &self.git.changed(&base, &head)?, &changed);
                let mut held = Some(guard);
                if check && round < 2 {
                    held.take();
                }
                if !changed.is_empty() && languages_needing_reconciliation(self, &changed)? {
                    oid = self.formatted(scope, &oid, vec![], cancel).await?;
                }
                if check {
                    oid = self.verify(scope, "post-merge", &head, oid, cancel).await?;
                }
                if held.is_none() {
                    held = Some(self.main.enter(cancel).await?);
                }
                check_cancel(cancel)?;
                let current = self.head()? == head;
                if current {
                    publish(&self.store, &self.git, &format!("unit:{}", unit.id), &oid)?;
                }
                drop(held);
                Ok::<_, anyhow::Error>((current, oid))
            }
            .await;
            match result {
                Ok((true, oid)) => {
                    return self.store.end(id, "passed", &json!({"resultCommit":oid}));
                }
                Ok((false, oid)) => {
                    self.store.end(
                        id,
                        "cancelled",
                        &json!({"summary":"Superseded by a concurrent head update"}),
                    )?;
                    (base, candidate) = (head, oid);
                }
                Err(e) => {
                    let status = if cancel.is_cancelled() {
                        "cancelled"
                    } else if e.is::<Paused>() {
                        "paused"
                    } else {
                        "failed"
                    };
                    self.store
                        .end(id, status, &json!({"diagnostics":e.to_string()}))?;
                    return Err(e);
                }
            }
        }
        anyhow::bail!("Head changed during serialized merge")
    }
}

fn languages_needing_reconciliation(engine: &Engine, changed: &[String]) -> Result<bool> {
    let pack = crate::languages::target(&engine.spec)?;
    Ok(pack.reconcile.is_some() && changed.iter().any(|p| pack.is_lockfile(p)))
}

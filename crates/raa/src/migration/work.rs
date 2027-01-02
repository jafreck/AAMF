use super::{Budget, Engine, Replan, Scope, agents, check_cancel, verification};
use crate::{config::Review, domain::paths_overlap, languages};
use anyhow::{Context, Result, bail, ensure};
use cadre::{Graph, Info};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

fn blocked(check: &Value) -> bool {
    check["severity"] == "hard" && check["passed"] != true
}

fn blocking(response: &Value) -> Vec<Value> {
    let mut issues: Vec<_> = response["findings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| matches!(f["severity"].as_str(), Some("critical" | "major") | None))
        .cloned()
        .collect();
    if issues.is_empty() && response["status"] == "failed" {
        issues.push(json!({"severity":"major","message":response["summary"]}));
    }
    issues
}

fn settled<T>(result: Result<T>, cleanup: cadre::Result<Info>) -> Result<T> {
    match (result, cleanup) {
        (result, Ok(_)) => result,
        (Err(e), Err(extra)) => Err(e.context(format!("Lease cleanup also failed: {extra}"))),
        (_, Err(e)) => Err(e.into()),
    }
}

impl Engine {
    async fn work<T, F, Fut>(
        &self,
        weight: u32,
        cancel: &CancellationToken,
        operation: F,
    ) -> Result<Arc<T>>
    where
        T: Send + Sync + 'static,
        F: Fn(cadre::Context) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<T>> + Send + 'static,
    {
        check_cancel(cancel)?;
        let mut graph = Graph::new();
        let task = graph.task("work", move |ctx| {
            let job = operation(ctx);
            async move {
                job.await
                    .map_err(|e| cadre::Error::Application(Arc::from(e.into_boxed_dyn_error())))
            }
        });
        graph.lane(task, "work").weight(task, weight.max(1));
        let run = self.session.start(&graph).await?;
        let result = tokio::select! {
            result=run.result()=>result,
            _=cancel.cancelled()=>{
                let stopped=run.cancel().await;
                let done=run.result().await;
                if !matches!(done,Err(cadre::Error::Cancelled)){stopped?;}
                done
            }
        };
        check_cancel(cancel)?;
        Ok(result?.output(task)?)
    }

    pub(super) async fn invoke(
        &self,
        scope: Scope<'_>,
        job: &'static str,
        base: &str,
        attempt: u32,
        mut payload: Value,
        cancel: &CancellationToken,
    ) -> Result<(Value, String)> {
        check_cancel(cancel)?;
        let role = agents::role(job)?;
        let unit = scope.unit_id();
        let task = scope.task_id();
        payload["guidance"] = json!(self.store.guidance(unit, task)?);
        if let Some(u) = scope.unit {
            let plan = self.plan()?;
            payload["unit"] = json!({"id":u.id,"root":u.root,"contract":u.contract,"dependsOn":u.depends_on,"packageName":u.package_name});
            payload["architecture"] = json!(plan.architecture);
            payload["upstreamContracts"] = json!(
                plan.units
                    .iter()
                    .filter(|p| u.depends_on.contains(&p.id))
                    .map(|p| json!({"id":p.id,"root":p.root,"contract":p.contract}))
                    .collect::<Vec<_>>()
            );
        }
        if let Some(t) = scope.task {
            payload["task"] = json!(t);
        }
        if let Some(limit) = self.spec.budgets.token_budget
            && self.store.tokens()? >= limit
        {
            return Err(Budget.into());
        }
        let id = self.store.start(job, Some(role), unit, task, base)?;
        let mut details = json!({});
        let result=async {
            let lease=Arc::new(self.session.workspace().private_checkout(base,role=="worker").await?);
            let store=self.store.clone();
            let operation = agents::run(
                &self.spec, job, attempt, payload,
                move |r| store.settle(id, &r.model, &r.prompt_hash, &r.usage),
                |call| {
                    let lease = lease.clone();
                    self.work(scope.weight, cancel, move |ctx| {
                        let lease = lease.clone();
                        let call = call.clone();
                        async move { call.dispatch(&ctx, &lease).await }
                    })
                },
            ).await;
            let candidate=async {
                let receipt=operation?;
                let out=&receipt.output;
                details=json!({"model":receipt.model,"promptHash":receipt.prompt_hash,"usage":receipt.usage,
                    "diagnostics":receipt.diagnostics,"findings":out["findings"],"summary":out["summary"]});
                if let Some(error)=&receipt.diagnostics {bail!("{job}: {error}");}
                check_cancel(cancel)?;
                let mut oid=base.to_owned();
                if role=="worker" && out["status"]=="pass" {
                    oid=self.git.capture(&self.session,&lease,base,&self.message(scope,job,Some(id)),&self.spec).await?;
                    if let Some(t)=scope.task {
                        for path in self.git.changed(base,&oid)? {
                            ensure!(t.paths.iter().any(|p|paths_overlap(p,&path)),"Task {} changed undeclared path: {path}",t.id);
                        }
                    }
                    if oid!=base {details["resultCommit"]=json!(oid);}
                }
                Ok((out.clone(),oid))
            }.await;
            settled(candidate,self.session.use_lease(&lease).release().await)
        }.await;
        let status = match &result {
            Ok((out, _)) if out["status"] == "pass" => "passed",
            Ok(_) => "failed",
            Err(error) => {
                details["diagnostics"] = json!(format!("{error:#}"));
                if cancel.is_cancelled() {
                    "cancelled"
                } else {
                    "failed"
                }
            }
        };
        self.store.end(id, status, &details)?;
        let (out, oid) = result?;
        if let (Some(unit), Some(reason)) = (unit, out["replanReason"].as_str()) {
            return Err(Replan {
                unit: unit.into(),
                reason: reason.into(),
            }
            .into());
        }
        Ok((out, oid))
    }

    pub(super) async fn edit(
        &self,
        scope: Scope<'_>,
        job: &'static str,
        base: &str,
        mut payload: Value,
        cancel: &CancellationToken,
    ) -> Result<String> {
        let prior = if let Some(task) = scope.task_id() {
            u32::try_from(
                self.store.task(task)?["attempts"]
                    .as_u64()
                    .context("Missing attempt count")?,
            )?
        } else {
            0
        };
        for round in 0..=self.spec.budgets.max_repair_attempts {
            if job == "task" {
                self.store.set_task(
                    scope.task_id().context("Missing task")?,
                    "running",
                    Some(base),
                    None,
                )?;
            }
            let (output, oid) = self
                .invoke(
                    scope,
                    job,
                    base,
                    prior
                        .checked_add(round + 1)
                        .context("Attempt counter overflow")?,
                    payload.clone(),
                    cancel,
                )
                .await?;
            if output["status"] == "pass" {
                return Ok(oid);
            }
            payload["previousError"] = output["summary"].clone();
        }
        Err(self.exhausted(format!("{job} failed: {}", payload["previousError"])))
    }

    pub(super) async fn formatted(
        &self,
        scope: Scope<'_>,
        oid: &str,
        changed: Vec<String>,
        cancel: &CancellationToken,
    ) -> Result<String> {
        let lease = Arc::new(self.session.workspace().private_checkout(oid, true).await?);
        let info = lease.clone();
        let spec = self.spec.clone();
        let result = async {
            self.work(scope.weight, cancel, move |ctx| {
                let (info, spec, changed) = (info.clone(), spec.clone(), changed.clone());
                async move { verification::format(&ctx, &info, &spec, &changed).await }
            })
            .await?;
            self.git
                .capture(
                    &self.session,
                    &lease,
                    oid,
                    &self.message(scope, "check", None),
                    &self.spec,
                )
                .await
        }
        .await;
        settled(result, self.session.use_lease(&lease).release().await)
    }

    async fn checks(
        &self,
        scope: Scope<'_>,
        kind: &'static str,
        oid: &str,
        cancel: &CancellationToken,
    ) -> Result<Vec<Value>> {
        let id = self
            .store
            .start("check", None, scope.unit_id(), None, oid)?;
        let result = async {
            let lease = Arc::new(self.session.workspace().private_checkout(oid, true).await?);
            let (info, spec, unit) = (lease.clone(), self.spec.clone(), scope.unit.cloned());
            let result = self.work(scope.weight, cancel, move |ctx| {
                let (info, spec, unit) = (info.clone(), spec.clone(), unit.clone());
                async move { verification::check(&ctx, &info, &spec, kind, unit.as_ref()).await }
            }).await;
            settled(result, self.session.use_lease(&lease).release().await)
        }
        .await;
        match result {
            Err(e) => {
                self.store.end(
                    id,
                    if cancel.is_cancelled() {
                        "cancelled"
                    } else {
                        "failed"
                    },
                    &json!({"diagnostics":e.to_string()}),
                )?;
                Err(e)
            }
            Ok(checks) => {
                let failures = checks
                    .iter()
                    .filter(|c| blocked(c))
                    .cloned()
                    .collect::<Vec<_>>();
                let pass = failures.is_empty();
                self.store.end(
                    id,
                    if pass { "passed" } else { "failed" },
                    &json!({"resultCommit":oid,"checks":*checks,
                    "summary":if pass{"Checks passed"}else{"Hard checks failed"},
                    "diagnostics":(!pass).then(||json!(failures).to_string())}),
                )?;
                Ok(failures)
            }
        }
    }

    fn context(&self, scope: Scope<'_>, base: &str, oid: &str) -> Result<Value> {
        let mut payload = json!({"architecture":self.plan()?.architecture,"scope":["."]});
        if let Some(u) = scope.unit {
            payload["sourceContext"] = match scope.task {
                Some(t) => {
                    payload["scope"] = json!(t.paths);
                    self.source.context(&t.sources, &t.ranges)?
                }
                None => {
                    payload["scope"] = json!([u.root]);
                    self.source.unit_context(u)?
                }
            };
        }
        let changed = self.git.changed(base, oid)?;
        if changed.len() <= 25 {
            let diff = self.git.diff(base, oid)?;
            if diff.len() <= 65536 && diff.lines().take(2001).count() <= 2000 {
                payload["targetDiff"] = json!(diff);
                return Ok(payload);
            }
        }
        payload["targetDiff"] = json!({"changedFiles":changed.len(),"paths":changed.iter().take(200).collect::<Vec<_>>()});
        Ok(payload)
    }

    pub(super) async fn verify(
        &self,
        scope: Scope<'_>,
        kind: &'static str,
        base: &str,
        mut oid: String,
        cancel: &CancellationToken,
    ) -> Result<String> {
        let review = match kind {
            "workspace" => self.spec.checks.review != Review::None,
            "unit" => self.spec.checks.review == Review::Unit,
            "task" => self.spec.checks.review == Review::Task,
            _ => false,
        };
        let mut last = base.to_owned();
        let mut repairs = 0;
        let mut reviews = 0;
        loop {
            check_cancel(cancel)?;
            if kind != "task" {
                let changed = self.git.changed(&last, &oid)?;
                if !changed.is_empty() {
                    oid = self.formatted(scope, &oid, changed, cancel).await?;
                    last = oid.clone();
                }
                if kind == "workspace" && self.head()? != oid {
                    self.git.set_ref("head", &oid)?;
                    self.store.set_head(&oid, &self.git.tree(&oid)?)?;
                }
                if kind == "unit"
                    && let Some(id) = scope.unit_id()
                {
                    self.record_branch(id, &oid, "verifying", None)?;
                }
                let failed = self
                    .checks(
                        scope,
                        if kind == "post-merge" { "unit" } else { kind },
                        &oid,
                        cancel,
                    )
                    .await?;
                if !failed.is_empty() {
                    if repairs >= self.spec.budgets.max_repair_attempts {
                        return Err(
                            self.exhausted(format!("{kind} checks failed: {}", json!(failed)))
                        );
                    }
                    repairs += 1;
                    if let Some(id) = scope.unit_id() {
                        self.store.progress(id, true)?;
                    }
                    let mut payload = self.context(scope, base, &oid)?;
                    payload["diagnostics"] = json!(failed);
                    let (response, next) = self
                        .invoke(scope, "repair", &oid, repairs, payload, cancel)
                        .await?;
                    if response["status"] == "pass" {
                        oid = next;
                    }
                    continue;
                }
            }
            if !review {
                return Ok(oid);
            }
            if kind == "unit"
                && let Some(id) = scope.unit_id()
            {
                self.record_branch(id, &oid, "reviewing", None)?;
            }
            let mut payload = self.context(scope, base, &oid)?;
            let (response, _) = self
                .invoke(scope, "review", &oid, reviews + 1, payload.clone(), cancel)
                .await?;
            let issues = blocking(&response);
            if issues.is_empty() {
                return Ok(oid);
            }
            if reviews >= self.spec.budgets.max_review_rounds {
                return Err(self.exhausted(format!("{kind} review failed: {}", json!(issues))));
            }
            reviews += 1;
            if let Some(id) = scope.unit_id() {
                self.store.progress(id, false)?;
            }
            payload["findings"] = json!(issues);
            let (response, next) = self
                .invoke(scope, "repair", &oid, reviews, payload, cancel)
                .await?;
            if response["status"] == "pass" {
                oid = next;
            }
        }
    }

    pub(super) async fn conflict(
        &self,
        scope: Scope<'_>,
        candidate: &str,
        paths: &[String],
        cancel: &CancellationToken,
    ) -> Result<String> {
        let pack = languages::target(&self.spec)?;
        let reconcile = pack.reconcile.is_some() && paths.iter().all(|p| pack.is_lockfile(p));
        let mut payload = json!({"scope":paths,"details":{"conflictedFiles":paths}});
        for round in 0..=self.spec.budgets.max_repair_attempts {
            let oid = if reconcile {
                self.formatted(scope, candidate, Vec::new(), cancel).await?
            } else {
                let (response, oid) = self
                    .invoke(
                        scope,
                        "conflict",
                        candidate,
                        round + 1,
                        payload.clone(),
                        cancel,
                    )
                    .await?;
                if response["status"] != "pass" {
                    payload["previousError"] = response["summary"].clone();
                    continue;
                }
                oid
            };
            let files = self.git.files(&oid)?;
            let mut unresolved = Vec::new();
            for path in paths.iter().filter(|p| files.contains(p)) {
                let bytes = self.git.read(&oid, path)?;
                if bytes
                    .split(|b| *b == b'\n')
                    .any(|line| line.starts_with(b"<<<<<<< ") || line.starts_with(b">>>>>>> "))
                {
                    unresolved.push(path);
                }
            }
            if unresolved.is_empty() && oid != candidate {
                return Ok(oid);
            }
            payload["previousError"] = json!({"unresolved":unresolved});
        }
        bail!("Unresolved conflicts: {}", paths.join(", "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_review_without_major_findings_still_requires_repair() {
        let mut response =
            json!({"status":"failed","summary":"incomplete","findings":[{"severity":"minor"}]});
        assert_eq!(blocking(&response)[0]["message"], "incomplete");
        response["status"] = json!("pass");
        assert!(blocking(&response).is_empty());
    }
}

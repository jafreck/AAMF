mod graph;
mod locks;
mod planning;
mod work;

use crate::{
    agents,
    backend::{self, Action, Live, check_cancel, required},
    config::Spec,
    domain::{Plan, Stop, Task, Unit},
    knowledge::{self, Source},
    recovery,
    state::Store,
    verification,
    workspace::Git,
};
use anyhow::{Context, Result, bail, ensure};
use cadre::{Limits, Policy, Session};
use locks::{CommitQueue, FileLockManager};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, thiserror::Error)]
#[error("Migration paused: {0}")]
pub(crate) struct Paused(String);

#[derive(Debug, thiserror::Error)]
#[error("Unit {unit} requested replan: {reason}")]
struct Replan {
    unit: String,
    reason: String,
}

#[derive(Debug, thiserror::Error)]
#[error("Token budget exhausted")]
pub(crate) struct Budget;

struct Engine {
    spec: Spec,
    store: Store,
    git: Git,
    source: Source,
    session: Session,
    cancel: CancellationToken,
    locks: FileLockManager,
    main: CommitQueue,
}

#[derive(Clone, Copy, Default)]
struct Scope<'a> {
    unit: Option<&'a Unit>,
    task: Option<&'a Task>,
    weight: u32,
}

impl<'a> Scope<'a> {
    fn unit(unit: &'a Unit, weight: u32) -> Self {
        Self {
            unit: Some(unit),
            task: None,
            weight,
        }
    }
    fn unit_id(self) -> Option<&'a str> {
        self.unit.map(|u| u.id.as_str())
    }
    fn task_id(self) -> Option<&'a str> {
        self.task.map(|t| t.id.as_str())
    }
}

async fn bind(spec: &Spec, store: &Store, cancel: &CancellationToken) -> Result<Source> {
    let binding = store.binding()?;
    let flag = Arc::new(AtomicBool::new(false));
    let job = knowledge::bind(
        spec,
        binding
            .as_ref()
            .map(|(fp, manifest)| (fp.as_str(), manifest.as_str())),
        flag.clone(),
    );
    tokio::pin!(job);
    let source = tokio::select! {
        result=&mut job=>result?,
        _=cancel.cancelled()=>{
            flag.store(true,Ordering::Release);
            job.await?;
            bail!("Cancelled indexing");
        }
    };
    check_cancel(cancel)?;
    if let Some((fingerprint, _)) = &binding {
        ensure!(
            *fingerprint == source.fingerprint,
            "Source identity changed"
        );
    } else {
        store.bind(&source.fingerprint, &source.manifest)?;
    }
    Ok(source)
}

fn publish(store: &Store, git: &Git, name: &str, oid: &str) -> Result<()> {
    let tree = git.tree(oid)?;
    let suffix = name.replace(':', "/");
    git.set_refs(&["head", &format!("checkpoints/{suffix}")], oid)?;
    store.publish(name, oid, &tree)
}

pub(crate) async fn execute(
    spec: &Spec,
    store: &Store,
    git: Git,
    action: &Action,
    live: &Live,
    cancel: CancellationToken,
) -> Result<Value> {
    if let Action::Undo { target, .. } = action {
        live.phase(store, "recovery")?;
        return recovery::undo(store, &git, target, |oid, paths, id| {
            let cancel = cancel.clone();
            let git = git.clone();
            async move {
                let (fp, manifest) = store
                    .binding()?
                    .context("No bound source for conflict recovery")?;
                let source = knowledge::open_bound(spec, &fp, &manifest)?;
                let (engine, work) = Engine::open(spec.clone(), store, git, source, cancel).await?;
                let result = engine.resolve(&oid, &paths, &id).await;
                engine.session.close().await?;
                work.close()?;
                result
            }
        })
        .await;
    }
    live.phase(store, "indexing")?;
    let source = bind(spec, store, &cancel).await?;
    if store.checkpoint("init")?.is_none() {
        publish(store, &git, "init", &git.initial()?)?;
    }
    if action.stop() == &Stop::Init && !matches!(action, Action::Retry { .. }) {
        return backend::checkpoint(spec, "init");
    }
    let mut settings = spec.clone();
    if let Action::Retry {
        model: Some(model), ..
    } = action
    {
        let routes = &mut settings.agents.models;
        routes.default.get_or_insert_default().model = Some(model.to_owned());
        if let Some(route) = &mut routes.escalate {
            route.model = Some(model.to_owned());
        }
        for route in [
            &mut routes.planner,
            &mut routes.worker,
            &mut routes.reviewer,
        ]
        .into_iter()
        .flatten()
        {
            route.model = Some(model.to_owned());
        }
    }
    let (engine, work) = Engine::open(settings, store, git, source, cancel).await?;
    let engine = Arc::new(engine);
    let result = engine.run(action, live).await;
    let engine = Arc::into_inner(engine).context("Cadre still has active migration callbacks")?;
    engine.session.close().await?;
    work.close()?;
    result
}

impl Engine {
    async fn open(
        spec: Spec,
        store: &Store,
        git: Git,
        source: Source,
        cancel: CancellationToken,
    ) -> Result<(Self, tempfile::TempDir)> {
        let work = tempfile::Builder::new()
            .prefix("work-")
            .tempdir_in(&spec.state_dir)?;
        let mut policy = Policy {
            root: work.path().canonicalize()?,
            writable: true,
            network: true,
            ..Default::default()
        };
        policy
            .inputs
            .insert("source".into(), source.root.canonicalize()?);
        policy
            .inputs
            .insert("lore".into(), source.db_path.canonicalize()?);
        agents::configure(&spec, &mut policy)?;
        verification::configure(&spec, &mut policy)?;
        let n = spec.agents.concurrency;
        let session = Session::builder()
            .lane("unit", n)
            .lane("task", n)
            .lane("work", n)
            .limits(Limits {
                max_callbacks: n.checked_mul(3).context("Concurrency overflow")?.max(256),
                max_processes: n.max(16),
                ..Default::default()
            })
            .policy(policy)
            .repository(git.repository()?)
            .open()
            .await?;
        let probe = async {
            let head = store.head()?.context("Missing target revision")?;
            let info = session.workspace().private_checkout(head, true).await?;
            let lease = session.use_lease(&info);
            let proof = lease.verify().await;
            lease.release().await?;
            backend::confinement(proof?)
        }
        .await;
        if let Err(error) = probe {
            session.close().await?;
            return Err(error);
        }
        let engine = Engine {
            spec,
            source,
            store: store.clone(),
            git,
            session,
            cancel,
            locks: Default::default(),
            main: Default::default(),
        };
        Ok((engine, work))
    }

    async fn resolve(&self, oid: &str, paths: &[String], id: &str) -> Result<String> {
        let plan = self.plan()?;
        let unit = plan
            .units
            .iter()
            .find(|u| u.id == id)
            .context("Unknown conflict unit")?;
        self.conflict(Scope::unit(unit, 1), oid, paths, &self.cancel)
            .await
    }
    fn plan(&self) -> Result<Plan> {
        self.store.plan()?.context("Missing plan")
    }
    fn head(&self) -> Result<String> {
        self.store.head()?.context("Missing head")
    }
    fn exhausted(&self, msg: String) -> anyhow::Error {
        if self.spec.budgets.on_exhausted == crate::config::OnExhausted::Pause {
            Paused(msg).into()
        } else {
            anyhow::anyhow!(msg)
        }
    }
    fn record_branch(&self, unit: &str, oid: &str, status: &str, base: Option<&str>) -> Result<()> {
        self.git.set_ref(&format!("units/{unit}"), oid)?;
        self.store
            .set_unit(unit, status, base, Some((oid, &self.git.tree(oid)?)))
    }
    fn message(&self, scope: Scope<'_>, kind: &str, attempt: Option<i64>) -> String {
        let mut msg = format!(
            "{kind}: migration\n\nRAA-Run: {}\nRAA-Kind: {kind}",
            self.store.run_id
        );
        if let Some(id) = scope.unit_id() {
            msg.push_str(&format!("\nRAA-Unit: {id}"));
        }
        if let Some(id) = scope.task_id() {
            msg.push_str(&format!("\nRAA-Task: {id}"));
        }
        if let Some(id) = attempt {
            msg.push_str(&format!("\nRAA-Attempt: {id}"));
        }
        msg
    }
    async fn run(self: &Arc<Self>, action: &Action, live: &Live) -> Result<Value> {
        check_cancel(&self.cancel)?;
        let until = action.stop();
        if let Action::Retry {
            target,
            guidance,
            model,
            ..
        } = action
        {
            live.phase(&self.store, "recovery")?;
            let impact = recovery::preview(&self.spec, target)?;
            recovery::undo(
                &self.store,
                &self.git,
                target,
                |oid, paths, id| async move { self.resolve(&oid, &paths, &id).await },
            )
            .await?;
            let scope = required(&impact, "targetKind")?;
            let id = required(&impact, if scope == "task" { "taskId" } else { "unitId" })?;
            self.add_guidance(guidance, scope, id)?;
            self.store
                .event("retry", target, &json!({"guidance":guidance,"model":model}))?;
            if until == &Stop::Init {
                return backend::checkpoint(&self.spec, "init");
            }
        }
        if let Action::Replan {
            unit_id: unit,
            reason,
            guidance,
        } = action
        {
            self.add_guidance(guidance, "unit", unit)?;
            let reason = reason.as_deref().unwrap_or("Operator requested replan");
            return Ok(serde_json::to_value(self.replan(unit, reason).await?)?);
        }
        live.phase(&self.store, "planning")?;
        if self.store.checkpoint("plan")?.is_none() {
            let head = self.head()?;
            let plan = self.initial_plan(&head).await?;
            self.store.save_plan(&plan)?;
            publish(&self.store, &self.git, "plan", &head)?;
        }
        if until == &Stop::Plan {
            return backend::checkpoint(&self.spec, "plan");
        }
        let scope = Scope::default();
        if self.store.checkpoint("skeleton")?.is_none() {
            live.phase(&self.store, "scaffolding")?;
            let base = self.head()?;
            let source = &self.source;
            let seed = self.git.assets(&base, &source.root, &source.deliverables)?;
            let plan = self.plan()?;
            let payload = json!({"architecture":plan.architecture,"details":{"units":plan.units,"assets":source.deliverables},
                "sourceContext":source.overview()?,"scope":["."]});
            let candidate = self
                .edit(scope, "scaffold", &seed, payload, &self.cancel)
                .await?;
            let oid = self
                .verify(scope, "scaffold", &base, candidate, &self.cancel)
                .await?;
            publish(&self.store, &self.git, "skeleton", &oid)?;
        }
        if until == &Stop::Skeleton {
            return backend::checkpoint(&self.spec, "skeleton");
        }
        live.phase(&self.store, "executing")?;
        self.units(match until {
            Stop::Unit(id) => Some(id),
            _ => None,
        })
        .await?;
        if until == &Stop::Final && self.store.checkpoint("final")?.is_none() {
            live.phase(&self.store, "finalizing")?;
            let base = self
                .store
                .checkpoint("skeleton")?
                .context("Missing skeleton")?;
            let oid = self
                .verify(scope, "workspace", &base, self.head()?, &self.cancel)
                .await?;
            check_cancel(&self.cancel)?;
            publish(&self.store, &self.git, "final", &oid)?;
        }
        backend::checkpoint(&self.spec, &until.to_string())
    }

    fn add_guidance(&self, lines: &[String], scope: &str, id: &str) -> Result<()> {
        for line in lines {
            crate::state::add_guidance(&self.spec, scope, Some(id), line)?;
        }
        Ok(())
    }
}

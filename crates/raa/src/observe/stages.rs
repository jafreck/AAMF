use super::read_model::{Attempt, Check, Facts, Live};
use crate::config::{Review, Spec};
use serde_json::{Value, json};

fn stage_attempts<'a>(facts: &'a Facts, stage: &str) -> Vec<&'a Attempt> {
    facts.attempts.iter().filter(|a| a.scope == stage).collect()
}

fn checkpoint<'a>(facts: &'a Facts, name: &str) -> Option<&'a str> {
    facts
        .checkpoints
        .iter()
        .find(|c| c.name == name)
        .map(|c| c.commit.as_str())
}

fn sum_cost<'a>(attempts: impl Iterator<Item = &'a Attempt>) -> Option<f64> {
    attempts.filter_map(|a| a.cost).reduce(|a, b| a + b)
}

fn mapped(status: &str) -> &str {
    if status == "passed" { "done" } else { status }
}

fn short(commit: &str) -> String {
    commit.chars().take(7).collect()
}

fn step(
    id: &str,
    kind: &str,
    label: &str,
    meta: &str,
    status: &str,
    attempt: Option<&Attempt>,
) -> Value {
    json!({
        "id":id, "kind":kind, "label":label, "meta":meta, "status":status,
        "stage":if id.starts_with("setup:") {"setup"} else {"finalization"},
        "attemptId":attempt.map(|a|a.id), "trigger":null, "checks":[], "findings":[],
        "summary":attempt.map(|a|&a.summary), "diagnostics":attempt.map(|a|&a.diagnostics),
        "commit":attempt.map(|a|&a.result_commit), "durationMs":attempt.map(|a|a.duration_ms),
        "cost":attempt.map(|a|a.cost)
    })
}

fn timed(meta: &str, duration: Option<i64>) -> String {
    match duration {
        Some(ms) => format!("{meta} · {:.1}s", ms as f64 / 1000.0),
        None => meta.into(),
    }
}

fn check_meta(checks: &[&Check], failures: &[&str], status: &str, duration: Option<i64>) -> String {
    if !failures.is_empty() {
        return timed(&format!("{} ✗", failures.join(", ")), duration);
    }
    if !checks.is_empty() {
        let passed = checks.iter().filter(|c| c.passed).count();
        return timed(&format!("{passed}/{} ✓", checks.len()), duration);
    }
    match status {
        "running" | "verifying" => "running…".into(),
        "done" => timed("passed", duration),
        _ => status.into(),
    }
}

#[derive(Default)]
struct Chain {
    steps: Vec<Value>,
    checks: usize,
    repairs: usize,
    fixes: usize,
    reviews: usize,
    trigger: Option<String>,
    from_review: bool,
}

impl Chain {
    fn project(attempts: &[&Attempt], finalizing: bool, live_oracle: bool) -> Self {
        let mut chain = Chain::default();
        let multiple = attempts.iter().filter(|a| a.kind == "check").count() > 1;
        for a in attempts {
            match a.kind.as_str() {
                "check" => chain.check(a, finalizing, multiple, live_oracle),
                "repair" | "conflict" => chain.repair(a, finalizing),
                "review" if finalizing => chain.review(a),
                _ => {}
            }
        }
        chain
    }

    fn check(&mut self, a: &Attempt, finalizing: bool, multiple: bool, live_oracle: bool) {
        self.checks += 1;
        let n = self.checks;
        let checks: Vec<_> = a
            .checks
            .iter()
            .filter(|c| !finalizing || c.name != "oracle")
            .collect();
        let mut failed: Vec<_> = checks
            .iter()
            .filter(|c| !c.passed && c.severity == "hard")
            .map(|c| c.name.as_str())
            .collect();
        let oracle = a.checks.iter().find(|c| finalizing && c.name == "oracle");
        let show_oracle = oracle.is_some() || (live_oracle && a.status == "running");
        let only_oracle = checks.is_empty() && show_oracle;
        if !only_oracle {
            let duration = if finalizing && !checks.is_empty() {
                Some(checks.iter().map(|c| c.duration_ms).sum())
            } else {
                a.duration_ms
            };
            let status = if finalizing && !failed.is_empty() {
                "failed"
            } else if show_oracle {
                "done"
            } else if a.status == "running" {
                "verifying"
            } else {
                mapped(&a.status)
            };
            let (prefix, label) = if finalizing {
                ("fin", format!("Checks #{n}"))
            } else if multiple {
                ("setup", format!("Build Check #{n}"))
            } else {
                ("setup", "Build Check".into())
            };
            let mut item = step(
                &format!("{prefix}:check:{n}"),
                "check",
                &label,
                &check_meta(&checks, &failed, status, duration),
                status,
                Some(a),
            );
            item["checks"] = json!(checks);
            item["durationMs"] = json!(duration);
            if !failed.is_empty() || status == "done" {
                item["diagnostics"] = Value::Null;
                if finalizing {
                    item["summary"] = if !failed.is_empty() {
                        json!(format!("{} workspace check(s) failed", failed.len()))
                    } else {
                        json!("Workspace checks passed")
                    };
                }
            }
            self.steps.push(item);
        }
        if show_oracle {
            let (meta, status, summary) = match oracle {
                Some(c) if c.passed => (
                    timed("pass", Some(c.duration_ms)),
                    "done",
                    "Oracle verification passed.".into(),
                ),
                Some(c) => {
                    let exit = c
                        .exit_code
                        .map(|n| n.to_string())
                        .unwrap_or_else(|| "err".into());
                    failed.push("oracle");
                    (
                        timed(&format!("exit {exit}"), Some(c.duration_ms)),
                        "failed",
                        format!("Oracle failed (exit {exit})."),
                    )
                }
                None => (
                    "running…".into(),
                    "running",
                    "Running oracle verification…".into(),
                ),
            };
            let mut item = step(
                &format!("fin:oracle:{n}"),
                "oracle",
                &format!("Oracle #{n}"),
                &meta,
                status,
                Some(a),
            );
            item["checks"] = json!(oracle.into_iter().collect::<Vec<_>>());
            item["summary"] = json!(summary);
            item["diagnostics"] = Value::Null;
            item["durationMs"] = json!(oracle.map(|c| c.duration_ms));
            if !only_oracle {
                item["cost"] = Value::Null;
            }
            self.steps.push(item);
        }
        if !failed.is_empty() || matches!(a.status.as_str(), "failed" | "passed") {
            self.trigger = if !failed.is_empty() {
                Some(failed.join(", "))
            } else if a.status == "failed" {
                Some(if finalizing { "checks" } else { "build" }.into())
            } else {
                None
            };
            self.from_review = false;
        }
    }

    fn repair(&mut self, a: &Attempt, finalizing: bool) {
        let (kind, label, n) = if self.from_review {
            self.fixes += 1;
            ("fix", "Fix", self.fixes)
        } else {
            self.repairs += 1;
            ("repair", "Repair", self.repairs)
        };
        let prefix = if finalizing { "fin" } else { "setup" };
        let status = mapped(&a.status);
        let detail = match status {
            "running" => "running…".into(),
            "failed" => "failed".into(),
            _ => a
                .result_commit
                .as_deref()
                .map(short)
                .unwrap_or_else(|| status.into()),
        };
        let meta = match &self.trigger {
            Some(t) => format!("{t} · {detail}"),
            None => detail,
        };
        let mut item = step(
            &format!("{prefix}:{kind}:{n}"),
            "repair",
            &format!("{label} #{n}"),
            &meta,
            status,
            Some(a),
        );
        item["trigger"] = json!(self.trigger);
        self.steps.push(item);
        if status == "done" {
            self.trigger = None;
            self.from_review = false;
        }
    }

    fn review(&mut self, a: &Attempt) {
        self.reviews += 1;
        let n = self.reviews;
        let count = a
            .findings
            .iter()
            .filter(|f| !matches!(f.severity.as_str(), "minor" | "info"))
            .count();
        let minor = a.findings.len() - count;
        let status = if a.status == "running" {
            "reviewing"
        } else if count > 0 {
            "failed"
        } else {
            mapped(&a.status)
        };
        let meta = match a.status.as_str() {
            "running" => "reviewing…".into(),
            _ if minor > 0 && (count > 0 || a.status == "passed") => {
                format!("{count} blocking · {minor} minor")
            }
            _ if count > 0 => format!("{count} blocking"),
            "passed" => "0 blocking ✓".into(),
            other => other.into(),
        };
        let mut item = step(
            &format!("fin:review:{n}"),
            "review",
            &format!("Review #{n}"),
            &meta,
            status,
            Some(a),
        );
        item["findings"] = json!(a.findings);
        self.steps.push(item);
        if count > 0 || matches!(a.status.as_str(), "failed" | "passed") {
            self.trigger = if count > 0 {
                Some(format!(
                    "{count} finding{}",
                    if count == 1 { "" } else { "s" }
                ))
            } else if a.status == "failed" {
                Some("review".into())
            } else {
                None
            };
            self.from_review = self.trigger.is_some();
        }
    }
}

fn setup_status(done: bool, active: bool, latest: Option<&Attempt>) -> &str {
    if done {
        "done"
    } else if active {
        "running"
    } else {
        latest.map_or("pending", |a| mapped(&a.status))
    }
}

pub(super) fn setup(facts: &Facts, live: &Live, pending: usize) -> Value {
    let attempts = stage_attempts(facts, "setup");
    let latest = |kind: &str| attempts.iter().rev().copied().find(|a| a.kind == kind);
    let cost = |kind: &str| sum_cost(attempts.iter().copied().filter(|a| a.kind == kind));
    let verify: Vec<_> = attempts
        .iter()
        .copied()
        .filter(|a| matches!(a.kind.as_str(), "check" | "repair"))
        .collect();
    let init = checkpoint(facts, "init");
    let plan = checkpoint(facts, "plan");
    let skeleton = checkpoint(facts, "skeleton");
    let phase = live.phase.as_deref().unwrap_or_default();
    let init_status = setup_status(init.is_some(), phase == "indexing", None);
    let meta = init.map(short).unwrap_or_else(|| {
        if phase == "indexing" {
            "indexing…"
        } else {
            "pending"
        }
        .into()
    });
    let mut first = step("setup:init", "checkpoint", "Init", &meta, init_status, None);
    first["commit"] = json!(init);
    first["summary"] = match init {
        Some(sha) => json!(format!(
            "Captured initial revision {}",
            sha.chars().take(12).collect::<String>()
        )),
        None => json!("Waiting for initial source indexing."),
    };
    let a = latest("plan");
    let plan_status = setup_status(plan.is_some(), phase == "planning", a);
    let (units, tasks) = (facts.units.len(), facts.tasks.len());
    let meta = if plan.is_some() {
        let mut m = format!("{units} units · {tasks} tasks");
        if pending > 0 {
            m.push_str(&format!(" · {pending} JIT pending"));
        }
        m
    } else if plan_status == "running" {
        "planning…".into()
    } else {
        a.map_or("pending", |a| &a.status).to_owned()
    };
    let mut planning = step("setup:plan", "plan", "Plan", &meta, plan_status, a);
    planning["cost"] = json!(cost("plan"));
    if let Some(sha) = plan {
        planning["commit"] = json!(sha);
        if planning["summary"].is_null() {
            planning["summary"] = json!(format!("Planned {units} unit(s) and {tasks} task(s)."));
        }
    }
    let a = latest("scaffold");
    let scaffold_status = setup_status(
        skeleton.is_some() || a.is_some_and(|a| a.status == "passed"),
        phase == "scaffolding" && verify.is_empty(),
        a,
    );
    let commit = a.and_then(|a| a.result_commit.as_deref()).or(skeleton);
    let meta = commit.map(short).unwrap_or_else(|| {
        if scaffold_status == "running" {
            "scaffolding…"
        } else {
            scaffold_status
        }
        .into()
    });
    let mut scaffold = step(
        "setup:scaffold",
        "scaffold",
        "Scaffold",
        &meta,
        scaffold_status,
        a,
    );
    scaffold["commit"] = json!(commit);
    scaffold["cost"] = json!(cost("scaffold"));
    if skeleton.is_some() && scaffold["summary"].is_null() {
        scaffold["summary"] = json!("Target skeleton compiled and verified.");
    }
    let mut steps = vec![first, planning, scaffold];
    let chain = Chain::project(&verify, false, false);
    if verify.is_empty() && skeleton.is_none() {
        let mut item = step(
            "setup:check:1",
            "check",
            "Build Check",
            "build",
            "pending",
            None,
        );
        item["summary"] = json!("Verifies the target skeleton compiles.");
        steps.push(item);
    }
    steps.extend(chain.steps);
    let run_status = facts.run["status"].as_str().unwrap_or_default();
    let status = if skeleton.is_some() {
        "done"
    } else if matches!(phase, "starting" | "indexing" | "planning" | "scaffolding")
        || steps
            .iter()
            .any(|s| s["status"] == "running" || s["status"] == "verifying")
    {
        "running"
    } else if let Some(a) = attempts.last().filter(|a| a.status != "passed") {
        mapped(&a.status)
    } else if matches!(run_status, "cancelled" | "failed")
        || (!attempts.is_empty() && run_status == "paused")
    {
        run_status
    } else if steps.iter().any(|s| s["status"] == "paused") {
        "paused"
    } else if steps.iter().any(|s| s["status"] == "failed") {
        "failed"
    } else {
        "pending"
    };
    json!({"status":status, "doneCount":steps.iter().filter(|s|s["status"]=="done").count(),
        "totalCount":steps.len(), "repairCount":chain.repairs, "cost":sum_cost(attempts.iter().copied()),
        "steps":steps, "attemptIds":attempts.iter().map(|a|a.id).collect::<Vec<_>>()})
}

fn pending(
    commit: Option<&str>,
    live: bool,
    live_oracle: bool,
    oracle: bool,
    review: bool,
) -> Vec<Value> {
    let done = commit.is_some();
    let mut check = step(
        "fin:check:1",
        "check",
        "Workspace Checks",
        if done || live_oracle {
            "passed"
        } else {
            "build · test · lint"
        },
        if done || live_oracle {
            "done"
        } else if live {
            "verifying"
        } else {
            "pending"
        },
        None,
    );
    check["summary"] = json!(if done {
        "Workspace checks completed."
    } else {
        "Full-workspace dependencies, build, test, lint, and format checks."
    });
    let mut steps = vec![check];
    if oracle {
        let mut item = step(
            "fin:oracle:1",
            "oracle",
            "Oracle",
            if done {
                "passed"
            } else if live_oracle {
                "running…"
            } else {
                "parity suite"
            },
            if done {
                "done"
            } else if live_oracle {
                "running"
            } else {
                "pending"
            },
            None,
        );
        item["summary"] = json!(if done {
            "Oracle verification passed."
        } else {
            "Target oracle parity verification."
        });
        steps.push(item);
    }
    if review {
        let mut item = step(
            "fin:review:1",
            "review",
            "Workspace Review",
            if done { "passed" } else { "reviewer gate" },
            if done { "done" } else { "pending" },
            None,
        );
        item["summary"] = json!(if done {
            "Workspace review passed."
        } else {
            "Full-workspace reviewer gate after checks and oracle pass."
        });
        steps.push(item);
    }
    for s in &mut steps {
        s["commit"] = json!(commit);
    }
    steps
}

pub(super) fn finalization(spec: &Spec, facts: &Facts, live: &Live) -> Value {
    let attempts = stage_attempts(facts, "finalization");
    let commit = checkpoint(facts, "final");
    let finalizing = live.phase.as_deref() == Some("finalizing");
    let live_oracle = finalizing && live.check.as_deref() == Some("oracle");
    let oracle = spec.target.oracle.is_some()
        || live_oracle
        || attempts
            .iter()
            .any(|a| a.checks.iter().any(|c| c.name == "oracle"));
    let review = spec.checks.review != Review::None || attempts.iter().any(|a| a.kind == "review");
    let incomplete = facts
        .units
        .iter()
        .any(|u| u.status != "done" || u.needs_reverify);
    let running = attempts.last().filter(|a| a.status == "running");
    let stale = commit.is_none() && incomplete && running.is_none() && !finalizing;
    let chain = Chain::project(&attempts, true, live_oracle);
    let mut steps = chain.steps;
    if attempts.is_empty() {
        steps = pending(commit, finalizing, live_oracle, oracle, review);
    } else if commit.is_none() && !stale && chain.reviews == 0 {
        if oracle
            && steps
                .last()
                .is_some_and(|s| s["kind"] == "check" && s["status"] == "verifying")
        {
            let n = chain.checks;
            let mut item = step(
                &format!("fin:oracle:{n}"),
                "oracle",
                &format!("Oracle #{n}"),
                "waiting",
                "pending",
                None,
            );
            item["summary"] = json!("Runs after workspace checks complete.");
            steps.push(item);
        }
        if review
            && live.active
            && steps.last().is_some_and(|s| {
                (s["kind"] == "check" || s["kind"] == "oracle")
                    && matches!(
                        s["status"].as_str(),
                        Some("done" | "verifying" | "running" | "pending")
                    )
            })
        {
            let mut item = step(
                "fin:review:1",
                "review",
                "Workspace Review",
                "waiting",
                "pending",
                None,
            );
            item["summary"] = json!("Full-workspace reviewer gate after checks and oracle pass.");
            steps.push(item);
        }
    }
    let oracle_status = oracle.then(|| {
        if stale {
            "pending"
        } else {
            steps
                .iter()
                .rev()
                .find(|s| s["kind"] == "oracle")
                .and_then(|s| s["status"].as_str())
                .unwrap_or(if commit.is_some() { "done" } else { "pending" })
        }
    });
    let run_status = facts.run["status"].as_str().unwrap_or_default();
    let status = if commit.is_some() {
        "done"
    } else if let Some(a) = running {
        match a.kind.as_str() {
            "review" => "reviewing",
            "check" => "verifying",
            _ => "running",
        }
    } else if finalizing {
        "verifying"
    } else if stale {
        "pending"
    } else if !attempts.is_empty() {
        if matches!(run_status, "paused" | "failed" | "cancelled") {
            run_status
        } else {
            steps
                .last()
                .and_then(|s| s["status"].as_str())
                .unwrap_or("verifying")
        }
    } else if !facts.units.is_empty() && !incomplete && matches!(run_status, "failed" | "cancelled")
    {
        run_status
    } else {
        "pending"
    };
    let checks = attempts
        .iter()
        .rev()
        .find(|a| a.kind == "check" && !a.checks.is_empty())
        .map_or(&[][..], |a| a.checks.as_slice());
    json!({"status":status,"oracleConfigured":oracle,"reviewConfigured":review,"oracleStatus":oracle_status,
        "latestChecks":checks, "repairCount":chain.repairs+chain.fixes, "reviewCount":chain.reviews,
        "cost":sum_cost(attempts.iter().copied()), "checkpointCommit":commit, "steps":steps,
        "attemptIds":attempts.iter().map(|a|a.id).collect::<Vec<_>>()})
}

mod prompt;
mod provider;
mod response;

use crate::config::Spec;
use anyhow::{Context, Result, bail, ensure};
use cadre::{AgentOutput, AgentSettlement, Status};
use prompt::Prompt;
pub use provider::{configure, preflight};
use response::Contract;
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use tokio::sync::oneshot;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    Planner,
    Worker,
    Reviewer,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Planner => "planner",
            Self::Worker => "worker",
            Self::Reviewer => "reviewer",
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Job {
    Plan,
    PlanUnit,
    Replan,
    Scaffold,
    Task,
    Repair,
    Conflict,
    Review,
}

impl Job {
    fn parse(job: &str) -> Result<Self> {
        Self::ALL
            .into_iter()
            .find(|j| j.name() == job)
            .context("unknown agent job")
    }

    const ALL: [Self; 8] = [
        Self::Plan,
        Self::PlanUnit,
        Self::Replan,
        Self::Scaffold,
        Self::Task,
        Self::Repair,
        Self::Conflict,
        Self::Review,
    ];

    fn name(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::PlanUnit => "plan-unit",
            Self::Replan => "replan",
            Self::Scaffold => "scaffold",
            Self::Task => "task",
            Self::Repair => "repair",
            Self::Conflict => "conflict",
            Self::Review => "review",
        }
    }

    fn role(self) -> Role {
        match self {
            Self::Plan | Self::PlanUnit | Self::Replan => Role::Planner,
            Self::Review => Role::Reviewer,
            Self::Scaffold | Self::Task | Self::Repair | Self::Conflict => Role::Worker,
        }
    }
}

pub fn role(job: &str) -> Result<&'static str> {
    Ok(Job::parse(job)?.role().name())
}

#[derive(Clone, Debug)]
pub struct Receipt {
    pub output: Value,
    pub model: String,
    pub prompt_hash: String,
    pub usage: Value,
    pub diagnostics: Option<String>,
}

#[derive(Clone, Default)]
struct Usage {
    input: Option<u64>,
    output: Option<u64>,
    cost: Option<f64>,
    partial: bool,
}

impl Usage {
    fn add(&mut self, event: &AgentSettlement) {
        let usage = &event.usage;
        for (total, count) in [
            (&mut self.input, usage.input_tokens),
            (&mut self.output, usage.output_tokens),
        ] {
            if let Some(n) = count {
                *total = Some(total.unwrap_or(0).saturating_add(n));
            } else if event.launched != Some(false) {
                self.partial = true;
            }
        }
        if let Some(cost) = &usage.cost
            && cost.currency.eq_ignore_ascii_case("USD")
        {
            self.cost = Some(self.cost.unwrap_or(0.0) + cost.amount);
        }
        self.partial |= event.status != Status::Completed && event.launched != Some(false);
    }

    fn value(&self) -> Value {
        let coverage = if self.input.is_none() && self.output.is_none() {
            "unknown"
        } else if self.partial {
            "partial"
        } else {
            "complete"
        };
        json!({"input":self.input, "output":self.output, "cacheRead":null, "cacheWrite":null, "cost":self.cost, "coverage":coverage})
    }
}

impl Receipt {
    fn fail(mut self, code: &str) -> Self {
        let detail = match code {
            "UNSUPPORTED_RESULT" => {
                "UNSUPPORTED_RESULT: use a qualified ACP client or a peer advertising cadreFinalMessage"
            }
            _ => code,
        };
        self.output = json!({"status":"failed","summary":detail,"findings":[]});
        self.diagnostics = Some(detail.to_owned());
        self
    }
}

fn failure(event: &AgentSettlement) -> Option<&'static str> {
    if event.cleanup_error {
        Some("TEARDOWN_FAILED")
    } else if event.recording_error {
        Some("RECORDING_FAILED")
    } else {
        match event.status {
            Status::Completed => None,
            Status::Cancelled => Some("CANCELLED"),
            Status::TimedOut => Some(event.error_code.unwrap_or("TIMED_OUT")),
            Status::Failed => Some(event.error_code.unwrap_or("AGENT_FAILED")),
        }
    }
}

struct Assignment {
    spec: Spec,
    prompt: Prompt,
    contract: Contract,
    request: provider::Request,
    settle: Box<dyn Fn(Receipt) -> Result<()> + Send + Sync>,
}

pub struct Call {
    assignment: Arc<Assignment>,
    usage: Usage,
    correction: Option<&'static str>,
    outcome: OnceLock<(Usage, Option<Receipt>)>,
}

pub async fn run<F>(
    spec: &Spec,
    job: &str,
    attempt: u32,
    payload: Value,
    settle: impl Fn(Receipt) -> Result<()> + Send + Sync + 'static,
    mut submit: impl FnMut(Arc<Call>) -> F,
) -> Result<Arc<Receipt>>
where
    F: Future<Output = Result<Arc<Receipt>>>,
{
    let mut call = Arc::new(Call::new(spec, job, attempt, payload, settle)?);
    let mut transport = spec.agents.transport_retries;
    let mut corrections = spec.agents.schema_retries;
    loop {
        let result = submit(Arc::clone(&call)).await;
        let Some((usage, failed)) = call.outcome.get() else {
            return result;
        };
        let receipt = match result {
            Ok(receipt) => receipt,
            Err(error) => match failed {
                Some(receipt) => Arc::new(receipt.clone()),
                None => return Err(error),
            },
        };
        let correction = match receipt.diagnostics.as_deref() {
            Some("RATE_LIMITED") if transport > 0 => {
                transport -= 1;
                call.correction
            }
            Some("INVALID_JSON" | "MISSING_RESULT" | "INVALID_RESULT") if corrections > 0 => {
                corrections -= 1;
                Some("INVALID_RESULT")
            }
            _ => return Ok(receipt),
        };
        call = Arc::new(Call {
            assignment: Arc::clone(&call.assignment),
            usage: usage.clone(),
            correction,
            outcome: OnceLock::new(),
        });
    }
}

impl Call {
    fn new(
        spec: &Spec,
        job: &str,
        attempt: u32,
        payload: Value,
        settle: impl Fn(Receipt) -> Result<()> + Send + Sync + 'static,
    ) -> Result<Self> {
        ensure!(attempt > 0, "agent attempts are one-based");
        let job = Job::parse(job)?;
        let contract = Contract::for_job(job);
        let prompt = Prompt::build(spec, job, attempt, payload, &contract.schema)?;
        let mut request = provider::prepare(&spec.agents, job.role(), attempt)?;
        if job.role() == Role::Worker {
            request.launch.toolchains = (0..crate::verification::toolchains(spec)?.len())
                .map(|i| format!("raa{i}"))
                .collect();
        }
        Ok(Self {
            assignment: Arc::new(Assignment {
                spec: spec.clone(),
                prompt,
                contract,
                request,
                settle: Box::new(settle),
            }),
            usage: Usage::default(),
            correction: None,
            outcome: OnceLock::new(),
        })
    }

    pub async fn dispatch(&self, ctx: &cadre::Context, lease: &cadre::Info) -> Result<Receipt> {
        let Assignment {
            spec,
            prompt,
            contract,
            request,
            ..
        } = self.assignment.as_ref();
        let correction = self.correction;
        let mut launch = request.launch.clone();
        launch.evidence.clone_from(&prompt.evidence);
        let mut agent = request.agent.clone();
        let bundle = prompt.stage(spec)?;
        let slot = bundle
            .as_ref()
            .map(|(name, _)| name.as_str())
            .unwrap_or_default();
        if !slot.is_empty() {
            launch.inputs.push(slot.to_owned());
        }
        agent.prompt = prompt.render(slot, correction);
        let receipt = Receipt {
            output: Value::Null,
            model: request.model.clone(),
            prompt_hash: prompt.digest(correction),
            usage: self.usage.value(),
            diagnostics: None,
        };
        let mut settled = receipt.clone();
        let mut measured = self.usage.clone();
        let assignment = Arc::clone(&self.assignment);
        let (tx, rx) = oneshot::channel();
        let result = ctx
            .use_lease(lease)
            .agent_with_settlement(launch, agent, move |event| async move {
                measured.add(&event);
                settled.usage = measured.value();
                if let Some(model) = &event.model {
                    settled.model.clone_from(model);
                }
                if let Some(code) = failure(&event) {
                    settled = settled.fail(code);
                }
                let cleanup = bundle.map(|(_, dir)| dir.close()).transpose();
                let recorded = (assignment.settle)(settled.clone());
                let _ = tx.send((settled, measured));
                cleanup?;
                recorded.map_err(|_| cadre::Error::Callback("agent accounting failed".into()))
            })
            .await;
        let Ok((mut receipt, measured)) = rx.await else {
            let code = match result {
                Err(cadre::Error::Runtime { code, .. }) => code,
                Err(cadre::Error::Cancelled) => "CANCELLED",
                Err(_) => "AGENT_NOT_ADMITTED",
                Ok(_) => bail!("missing Cadre settlement"),
            };
            return Ok(receipt.fail(code));
        };
        let failed = match result {
            Ok(result) => {
                if let Some(AgentOutput::Text(text)) = result.output()
                    && let Some(output) = contract.parse(text)
                {
                    receipt.output = output;
                } else {
                    receipt = receipt.fail("INVALID_RESULT");
                }
                None
            }
            Err(cadre::Error::Agent(_)) => Some(receipt.clone()),
            Err(error) => return Err(error.into()),
        };
        ensure!(
            self.outcome.set((measured, failed)).is_ok(),
            "agent call settled twice"
        );
        Ok(receipt)
    }
}

#[cfg(test)]
mod tests;

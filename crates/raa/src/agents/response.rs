use super::Job;
use crate::domain::{Plan, PlanPatch, SkippedSource, Task, valid_id, valid_path};
use schemars::{JsonSchema, schema_for};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

#[derive(Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Severity {
    Critical,
    #[default]
    Major,
    Minor,
    Info,
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Finding {
    id: String,
    message: String,
    #[schemars(length(min = 1))]
    paths: Vec<String>,
    #[serde(default)]
    severity: Severity,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_ref: Option<String>,
}

impl Finding {
    fn valid(&self) -> bool {
        valid_id(&self.id)
            && !self.message.is_empty()
            && !self.paths.is_empty()
            && self.paths.iter().all(|p| p == "." || valid_path(p))
            && !self.category.as_ref().is_some_and(String::is_empty)
            && !self.source_ref.as_ref().is_some_and(String::is_empty)
    }
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Reply<Success, Failure> {
    Pass(Body<Success>),
    Failed(Body<Failure>),
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Body<T> {
    summary: String,
    #[serde(default)]
    findings: Vec<Finding>,
    #[serde(flatten)]
    result: T,
}

#[derive(Serialize, Deserialize, JsonSchema)]
struct Empty {}

#[derive(Serialize, Deserialize, JsonSchema)]
struct Planned {
    plan: Plan,
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Expanded {
    #[schemars(length(min = 1))]
    tasks: Vec<Task>,
    #[serde(default)]
    skipped_sources: Vec<SkippedSource>,
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Replanned {
    plan_patch: PlanPatch,
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Blocked {
    #[serde(skip_serializing_if = "Option::is_none")]
    replan_reason: Option<String>,
}

pub(super) struct Contract {
    pub schema: schemars::Schema,
    validate: fn(Value) -> Option<Value>,
}

impl Contract {
    pub fn for_job(job: Job) -> Self {
        match job {
            Job::Plan => Self::new::<Planned, Empty>(),
            Job::PlanUnit => Self::new::<Expanded, Blocked>(),
            Job::Replan => Self::new::<Replanned, Empty>(),
            Job::Review => Self::new::<Empty, Empty>(),
            _ => Self::new::<Empty, Blocked>(),
        }
    }

    fn new<S, F>() -> Self
    where
        S: Serialize + DeserializeOwned + JsonSchema,
        F: Serialize + DeserializeOwned + JsonSchema,
    {
        Self {
            schema: schema_for!(Reply<S, F>),
            validate: |value| {
                if value
                    .get("tasks")
                    .is_some_and(|v| v.as_array().is_none_or(Vec::is_empty))
                    || value
                        .get("replanReason")
                        .is_some_and(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
                {
                    return None;
                }
                let reply = serde_json::from_value::<Reply<S, F>>(value).ok()?;
                let findings = match &reply {
                    Reply::Pass(body) => &body.findings,
                    Reply::Failed(body) => &body.findings,
                };
                if !findings.iter().all(Finding::valid) {
                    return None;
                }
                let mut value = serde_json::to_value(reply).ok()?;
                if let Some(Value::String(reason)) = value.get_mut("replanReason") {
                    *reason = reason.trim().to_owned();
                }
                Some(value)
            },
        }
    }

    pub fn parse(&self, text: &str) -> Option<Value> {
        let text = text.trim();
        if let Ok(value) = serde_json::from_str(text) {
            return (self.validate)(value);
        }
        let mut opening = None;
        let mut start = 0;
        let mut answer = None;
        for line in text.split_inclusive('\n') {
            let marker = line.trim();
            if let Some(begin) = opening {
                if marker == "```" {
                    if let Some(value) = serde_json::from_str(&text[begin..start])
                        .ok()
                        .and_then(self.validate)
                    {
                        answer = Some(value);
                    }
                    opening = None;
                }
            } else if marker == "```" || marker.eq_ignore_ascii_case("```json") {
                opening = Some(start + line.len());
            }
            start += line.len();
        }
        if answer.is_some() {
            return answer;
        }

        let mut rest = text;
        while let Some(begin) = rest.find('{') {
            let candidate = &rest[begin..];
            let mut stream = serde_json::Deserializer::from_str(candidate).into_iter::<Value>();
            if let Some(Ok(value)) = stream.next() {
                if let Some(valid) = (self.validate)(value) {
                    answer = Some(valid);
                }
                rest = &candidate[stream.byte_offset()..];
            } else {
                rest = &candidate[1..];
            }
        }
        answer
    }
}

use crate::domain::{is_glob_path, valid_glob_path, valid_id, valid_path};
use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{DeserializeOwned, Error},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::{Component, Path, PathBuf};

mod input;
use input::*;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub name: String,
    pub state_dir: PathBuf,
    pub source: Source,
    pub target: Target,
    pub guidance: Vec<String>,
    pub dependencies: DependencyPolicy,
    pub checks: Checks,
    pub planning: Planning,
    pub budgets: Budgets,
    pub agents: Agents,
    pub languages: BTreeMap<String, CustomLanguage>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    #[schemars(regex(pattern = "\\S"))]
    pub path: PathBuf,
    #[serde(deserialize_with = "one_or_many")]
    #[schemars(schema_with = "language_list")]
    pub languages: Vec<String>,
    #[serde(default = "include")]
    #[schemars(length(min = 1), inner(regex(pattern = "\\S")))]
    pub include: Vec<String>,
    #[serde(default = "exclude")]
    #[schemars(inner(regex(pattern = "\\S")))]
    pub exclude: Vec<String>,
    #[serde(default)]
    #[schemars(inner(length(min = 1)))]
    pub entry_points: Vec<String>,
    #[serde(default, deserialize_with = "object_list")]
    pub assets: Vec<Asset>,
    #[serde(default, deserialize_with = "object")]
    #[schemars(extend("default" = {}))]
    pub indexing: Indexing,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Indexing {
    #[schemars(inner(regex(pattern = "\\S")))]
    pub exclude: Vec<String>,
    #[serde(deserialize_with = "object_map")]
    #[schemars(extend("propertyNames" = {"pattern":"^[a-z0-9][a-z0-9.+#_-]*$"}))]
    pub indexers: BTreeMap<String, Indexer>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Indexer {
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", regex(pattern = "\\S"))]
    pub command: Option<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<String>", inner(regex(pattern = "\\S")))]
    pub args: Option<Vec<String>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", length(min = 1))]
    pub cwd: Option<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "u32", range(min = 1, max = 2147483647))]
    pub timeout_ms: Option<u32>,
    #[schemars(extend("propertyNames" = {"pattern":"^[A-Za-z_][A-Za-z_0-9]*$"}, "additionalProperties" = {"type":"string","pattern":"\\S"}))]
    pub env: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", try_from = "AssetInput")]
pub struct Asset {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    pub role: AssetRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AssetRole {
    Deliverable,
    Reference,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Target {
    #[schemars(regex(pattern = "\\S"))]
    pub path: PathBuf,
    #[schemars(regex(pattern = "^[a-zA-Z0-9.+#_-]+$"))]
    pub language: String,
    #[serde(default, deserialize_with = "object")]
    pub commands: Commands,
    #[serde(
        default,
        deserialize_with = "optional_object",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Oracle")]
    pub oracle: Option<Oracle>,
    #[serde(default, deserialize_with = "object")]
    #[schemars(extend("default" = {}))]
    pub git: Git,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Git {
    pub auto_init: bool,
}

impl Default for Git {
    fn default() -> Self {
        Self { auto_init: true }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Commands {
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "ScopedCommand")]
    pub build: Option<ScopedCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "ScopedCommand")]
    pub test: Option<ScopedCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "ScopedCommand")]
    pub lint: Option<ScopedCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "FormatCommand")]
    pub format: Option<FormatCommand>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(untagged, try_from = "ScopedInput")]
pub enum ScopedCommand {
    #[serde(serialize_with = "disabled")]
    Disabled,
    Command {
        workspace: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(untagged, try_from = "FormatInput")]
pub enum FormatCommand {
    #[serde(serialize_with = "disabled")]
    Disabled,
    Command {
        #[serde(skip_serializing_if = "Option::is_none")]
        fix: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        check: Option<String>,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomLanguage {
    #[schemars(inner(regex(pattern = "^[a-zA-Z0-9.+#_-]+$")))]
    pub aliases: Vec<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(
        with = "Vec<String>",
        length(min = 1),
        inner(regex(pattern = "^\\.?[a-zA-Z0-9_+.-]*[a-zA-Z0-9_+]$"))
    )]
    pub extensions: Option<Vec<String>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<String>", inner(regex(pattern = "\\S")))]
    pub ignore_patterns: Option<Vec<String>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "ScopedCommand")]
    pub build: Option<ScopedCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "ScopedCommand")]
    pub test: Option<ScopedCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "ScopedCommand")]
    pub lint: Option<ScopedCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "FormatCommand")]
    pub format: Option<FormatCommand>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<String>", inner(length(min = 1)))]
    pub lockfiles: Option<Vec<String>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "BTreeMap<String, String>", extend("propertyNames" = {"pattern":"^[A-Za-z_][A-Za-z_0-9]*$"}, "additionalProperties" = {"type":"string","minLength":1}))]
    pub cache_env: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Oracle {
    #[schemars(regex(pattern = "\\S"))]
    pub command: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "u32", range(min = 1, max = 2147483647))]
    pub timeout_ms: Option<u32>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<PathBuf>", inner(regex(pattern = "\\S")))]
    pub readable_paths: Option<Vec<PathBuf>>,
    #[serde(
        default,
        deserialize_with = "optional_literal",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "OracleNetwork")]
    pub network: Option<OracleNetwork>,
    #[serde(default, deserialize_with = "literal")]
    pub confinement: OracleConfinement,
    #[serde(
        default,
        deserialize_with = "services",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<OracleService>", length(min = 1))]
    pub services: Option<Vec<OracleService>>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum OracleNetwork {
    None,
    Loopback,
    UnixSocket,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OracleConfinement {
    #[default]
    Confined,
    None,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OracleService {
    #[schemars(regex(pattern = "^[A-Za-z][A-Za-z0-9_.-]{0,63}$"))]
    pub name: String,
    #[schemars(regex(pattern = "\\S"))]
    pub command: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "u32", range(min = 1, max = 2147483647))]
    pub ready_timeout_ms: Option<u32>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<String>", length(min = 1), inner(regex(pattern = "\\S")))]
    pub match_filters: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "kebab-case", try_from = "DependencyInput")]
pub enum DependencyPolicy {
    #[default]
    AllowAll,
    None,
    Allow(Vec<String>),
    Deny(Vec<String>),
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Agents {
    #[serde(deserialize_with = "literal")]
    pub runtime: Runtime,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", regex(pattern = "\\S"))]
    pub cli_command: Option<String>,
    #[schemars(inner(regex(pattern = "\\S")))]
    pub extra_args: Vec<String>,
    #[schemars(extend("propertyNames" = {"pattern":"^[A-Za-z_][A-Za-z_0-9]*$"}, "additionalProperties" = {"type":"string","pattern":"\\S"}))]
    pub env: BTreeMap<String, String>,
    #[schemars(range(min = 1))]
    pub concurrency: u32,
    #[schemars(range(min = 1, max = 2147483647))]
    pub timeout_ms: u32,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "u32", range(min = 1, max = 2147483647))]
    pub inactivity_timeout_ms: Option<u32>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "u32", range(min = 1, max = 2147483647))]
    pub progress_timeout_ms: Option<u32>,
    pub transport_retries: u32,
    pub schema_retries: u32,
    #[serde(deserialize_with = "object")]
    pub models: Models,
}

impl Default for Agents {
    fn default() -> Self {
        Self {
            runtime: Runtime::Antigravity,
            cli_command: None,
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            concurrency: 4,
            timeout_ms: 600_000,
            inactivity_timeout_ms: None,
            progress_timeout_ms: None,
            transport_retries: 1,
            schema_retries: 2,
            models: Models::default(),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Runtime {
    Copilot,
    ClaudeCode,
    Deepseek,
    Antigravity,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Models {
    #[serde(deserialize_with = "route", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "RouteInput")]
    pub default: Option<ModelRoute>,
    #[serde(deserialize_with = "route", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "RouteInput")]
    pub planner: Option<ModelRoute>,
    #[serde(deserialize_with = "route", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "RouteInput")]
    pub worker: Option<ModelRoute>,
    #[serde(deserialize_with = "route", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "RouteInput")]
    pub reviewer: Option<ModelRoute>,
    #[serde(
        deserialize_with = "optional_object",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Escalation")]
    pub escalate: Option<Escalation>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct ModelRoute {
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", regex(pattern = "\\S"))]
    pub model: Option<String>,
    #[serde(
        deserialize_with = "optional_literal",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Effort")]
    pub effort: Option<Effort>,
    #[serde(deserialize_with = "tier", skip_serializing_if = "Option::is_none")]
    #[schemars(
        with = "Option<ContextTier>",
        description = "Copilot context tier: long_context or null for standard."
    )]
    pub context: Option<ContextTier>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Escalation {
    #[schemars(range(min = 1))]
    pub on_attempt: u32,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String", regex(pattern = "\\S"))]
    pub model: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_literal",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Effort")]
    pub effort: Option<Effort>,
    #[serde(
        default,
        deserialize_with = "tier",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Option<ContextTier>")]
    pub context: Option<ContextTier>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ContextTier {
    #[serde(skip)]
    Standard,
    LongContext,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Checks {
    #[serde(deserialize_with = "literal")]
    pub lint: Lint,
    pub auto_format: bool,
    #[serde(deserialize_with = "literal")]
    pub review: Review,
    pub offline: bool,
    #[schemars(range(min = 1, max = 2147483647))]
    pub timeout_ms: u32,
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            lint: Lint::Advisory,
            auto_format: true,
            review: Review::Unit,
            offline: false,
            timeout_ms: 300_000,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Lint {
    Hard,
    Advisory,
    Off,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Review {
    None,
    Unit,
    Task,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Planning {
    #[schemars(range(min = 1))]
    pub max_unit_files: u32,
    #[schemars(range(min = 1))]
    pub max_unit_lines: u32,
}

impl Default for Planning {
    fn default() -> Self {
        Self {
            max_unit_files: 100,
            max_unit_lines: 25_000,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Budgets {
    pub max_repair_attempts: u32,
    pub max_review_rounds: u32,
    pub max_replans: u32,
    #[serde(deserialize_with = "literal")]
    pub on_exhausted: OnExhausted,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    #[schemars(with = "u64", range(min = 1, max = 9_007_199_254_740_991u64))]
    pub token_budget: Option<u64>,
}

impl Default for Budgets {
    fn default() -> Self {
        Self {
            max_repair_attempts: 3,
            max_review_rounds: 2,
            max_replans: 5,
            on_exhausted: OnExhausted::Pause,
            token_budget: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OnExhausted {
    Pause,
    Continue,
}

impl fmt::Display for Runtime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Copilot => "copilot",
            Self::ClaudeCode => "claude-code",
            Self::Deepseek => "deepseek",
            Self::Antigravity => "antigravity",
        })
    }
}

impl fmt::Display for Review {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unit => "unit",
            Self::Task => "task",
            Self::None => "none",
        })
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ConfigurationIssue {
    pub path: Vec<String>,
    pub message: String,
}

#[derive(Debug)]
pub struct ConfigurationError {
    pub issues: Vec<ConfigurationIssue>,
}

impl ConfigurationError {
    fn new(path: &str, error: impl fmt::Display) -> Self {
        let path = path
            .split('.')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        Self {
            issues: vec![ConfigurationIssue {
                path,
                message: error.to_string(),
            }],
        }
    }
}

impl fmt::Display for ConfigurationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Invalid configuration")?;
        for issue in &self.issues {
            if !issue.path.is_empty() {
                write!(f, ": {}", issue.path.join("."))?;
            }
            write!(f, ": {}", issue.message)?;
        }
        Ok(())
    }
}

impl std::error::Error for ConfigurationError {}

impl Spec {
    pub fn load(path: &Path) -> Result<Self> {
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        let input = serde_json::from_slice(&bytes).map_err(|e| ConfigurationError {
            issues: vec![ConfigurationIssue {
                path: vec![path.display().to_string()],
                message: format!("Invalid JSON: {e}"),
            }],
        })?;
        Self::parse(input, path.parent().unwrap_or(Path::new(".")))
    }

    pub fn parse(value: Value, base_dir: &Path) -> Result<Self> {
        let input: Input = object(value).map_err(|e| ConfigurationError::new("", e))?;
        Ok(input.resolve(base_dir)?)
    }

    pub fn database(&self) -> PathBuf {
        self.state_dir.join("run.db")
    }

    pub fn identity(&self) -> String {
        let identity = json!(["raa", 2, "run-identity", {
            "name": self.name,
            "sourcePath": self.source.path,
            "stateDir": self.state_dir,
            "targetPath": self.target.path,
        }]);
        format!("{:x}", Sha256::digest(identity.to_string()))
    }
}

pub fn schema() -> Value {
    let mut settings = schemars::generate::SchemaSettings::draft2020_12();
    settings.inline_subschemas = true;
    let mut schema = settings
        .into_generator()
        .into_root_schema_for::<Input>()
        .to_value();
    schema["$id"] = json!(
        "https://raw.githubusercontent.com/jafreck/RewriteAlmostAnything/main/config.schema.json"
    );
    schema
}

#[cfg(test)]
mod tests;

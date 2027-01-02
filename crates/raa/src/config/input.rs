use super::*;

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(
    title = "RAA Migration Configuration",
    description = "Configuration for a Rewrite Almost Anything (RAA) codebase migration."
)]
pub(super) struct Input {
    #[serde(
        rename = "$schema",
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(
        with = "String",
        description = "JSON Schema URI for editor validation."
    )]
    _schema: Option<String>,
    #[schemars(
        regex(pattern = "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$"),
        description = "Migration run identifier."
    )]
    name: String,
    #[serde(default = "state_dir")]
    #[schemars(
        regex(pattern = "\\S"),
        description = "Directory holding SQLite state, the Lore index and artifacts."
    )]
    state_dir: PathBuf,
    #[serde(deserialize_with = "object")]
    #[schemars(description = "Source repository, filters, assets and SCIP indexers.")]
    source: Source,
    #[serde(deserialize_with = "object")]
    #[schemars(description = "Target repository, language and verification commands.")]
    target: Target,
    #[serde(default, deserialize_with = "one_or_many")]
    #[schemars(
        with = "OneOrMany",
        description = "Global guidance for migration agents."
    )]
    guidance: Vec<String>,
    #[serde(default)]
    #[schemars(description = "External dependency policy.")]
    dependencies: DependencyPolicy,
    #[serde(default, deserialize_with = "object")]
    #[schemars(description = "Verification and review policy.", extend("default" = {}))]
    checks: Checks,
    #[serde(default, deserialize_with = "object")]
    #[schemars(description = "Maximum migration unit size.", extend("default" = {}))]
    planning: Planning,
    #[serde(default, deserialize_with = "object")]
    #[schemars(description = "Repair, review, replan and token limits.", extend("default" = {}))]
    budgets: Budgets,
    #[serde(default, deserialize_with = "object")]
    #[schemars(description = "Agent runtime, timeouts, retry and routing settings.", extend("default" = {}))]
    agents: Agents,
    #[serde(default, deserialize_with = "object_map")]
    #[schemars(description = "Custom language pack definitions.", extend("propertyNames" = {"pattern":"^[a-z0-9][a-z0-9.+#_-]*$"}))]
    languages: BTreeMap<String, CustomLanguage>,
}

fn state_dir() -> PathBuf {
    ".raa".into()
}

pub(super) fn include() -> Vec<String> {
    vec!["**/*".to_owned()]
}

pub(super) fn exclude() -> Vec<String> {
    vec![".git".to_owned()]
}

pub(super) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub(super) fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    struct Record<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for Record<T> {
        type Value = T;

        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("a JSON object")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(self, map: A) -> Result<T, A::Error> {
            T::deserialize(serde::de::value::MapAccessDeserializer::new(map))
        }
    }
    d.deserialize_map(Record(std::marker::PhantomData))
}

pub(super) fn optional_object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    object(d).map(Some)
}

#[derive(Deserialize)]
struct Object<T: DeserializeOwned>(#[serde(deserialize_with = "object")] T);

pub(super) fn object_list<'de, D: Deserializer<'de>, T: DeserializeOwned>(
    d: D,
) -> Result<Vec<T>, D::Error> {
    Ok(Vec::<Object<T>>::deserialize(d)?
        .into_iter()
        .map(|item| item.0)
        .collect())
}

pub(super) fn services<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<OracleService>>, D::Error> {
    object_list(d).map(Some)
}

pub(super) fn object_map<'de, D: Deserializer<'de>, T: DeserializeOwned>(
    d: D,
) -> Result<BTreeMap<String, T>, D::Error> {
    Ok(BTreeMap::<String, Object<T>>::deserialize(d)?
        .into_iter()
        .map(|(k, v)| (k, v.0))
        .collect())
}

pub(super) fn literal<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    T::deserialize(serde::de::value::StringDeserializer::new(
        String::deserialize(d)?,
    ))
}

pub(super) fn optional_literal<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    literal(d).map(Some)
}

#[derive(Deserialize, JsonSchema)]
#[serde(untagged)]
pub(super) enum OneOrMany {
    One(#[schemars(regex(pattern = "\\S"))] String),
    Many(#[schemars(inner(regex(pattern = "\\S")))] Vec<String>),
}

pub(super) fn language_list(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    let language = json!({"type":"string", "pattern":"^[a-zA-Z0-9.+#_-]+$"});
    schemars::json_schema!({"anyOf":[language, {"type":"array","minItems":1,"items":language}]})
}

pub(super) fn one_or_many<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    Ok(match OneOrMany::deserialize(d)? {
        OneOrMany::One(s) => vec![s],
        OneOrMany::Many(v) => v,
    })
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AssetInput {
    #[schemars(length(min = 1))]
    path: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String", length(min = 1))]
    target_path: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_literal",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "AssetRole")]
    role: Option<AssetRole>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String", regex(pattern = "\\S"))]
    notes: Option<String>,
}

impl TryFrom<AssetInput> for Asset {
    type Error = anyhow::Error;
    fn try_from(input: AssetInput) -> Result<Self> {
        let role = input.role.unwrap_or(if input.target_path.is_some() {
            AssetRole::Deliverable
        } else {
            AssetRole::Reference
        });
        ensure!(valid_glob_path(&input.path), "invalid asset path");
        ensure!(
            input.target_path.as_deref().is_none_or(valid_path),
            "invalid targetPath"
        );
        ensure!(
            role != AssetRole::Deliverable || input.target_path.is_some(),
            "deliverable assets require targetPath"
        );
        ensure!(
            input.notes.as_deref().is_none_or(text),
            "invalid asset notes"
        );
        Ok(Self {
            path: input.path,
            target_path: input.target_path,
            role,
            notes: input.notes,
        })
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum ScopedInput {
    Simple(#[schemars(regex(pattern = "\\S"))] String),
    Scoped {
        #[schemars(regex(pattern = "\\S"))]
        workspace: String,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String", regex(pattern = "\\S"))]
        unit: Option<String>,
    },
    Disabled(#[schemars(extend("const" = false))] bool),
}

impl TryFrom<ScopedInput> for ScopedCommand {
    type Error = anyhow::Error;
    fn try_from(input: ScopedInput) -> Result<Self> {
        let (workspace, unit) = match input {
            ScopedInput::Simple(s) => (s, None),
            ScopedInput::Scoped { workspace, unit } => (workspace, unit),
            ScopedInput::Disabled(false) => return Ok(Self::Disabled),
            ScopedInput::Disabled(true) => anyhow::bail!("expected a command or false"),
        };
        ensure!(
            text(&workspace) && unit.as_deref().is_none_or(text),
            "invalid workspace or unit command"
        );
        Ok(Self::Command { workspace, unit })
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum FormatInput {
    Simple(#[schemars(regex(pattern = "\\S"))] String),
    Commands {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String", regex(pattern = "\\S"))]
        fix: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String", regex(pattern = "\\S"))]
        check: Option<String>,
    },
    Disabled(#[schemars(extend("const" = false))] bool),
}

impl TryFrom<FormatInput> for FormatCommand {
    type Error = anyhow::Error;
    fn try_from(input: FormatInput) -> Result<Self> {
        let (fix, check) = match input {
            FormatInput::Simple(s) => (Some(s), None),
            FormatInput::Commands { fix, check } => (fix, check),
            FormatInput::Disabled(false) => return Ok(Self::Disabled),
            FormatInput::Disabled(true) => anyhow::bail!("expected a format command or false"),
        };
        ensure!(
            fix.is_some() || check.is_some(),
            "format command requires fix or check"
        );
        ensure!(
            fix.as_deref().is_none_or(text) && check.as_deref().is_none_or(text),
            "invalid format command"
        );
        Ok(Self::Command { fix, check })
    }
}

pub(super) fn disabled<S: Serializer>(s: S) -> Result<S::Ok, S::Error> {
    s.serialize_bool(false)
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Policy {
    AllowAll,
    None,
}

#[derive(Deserialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum DependencyInput {
    Policy(#[serde(deserialize_with = "literal")] Policy),
    Allow {
        #[schemars(length(min = 1), inner(regex(pattern = "\\S")))]
        allow: Vec<String>,
    },
    Deny {
        #[schemars(length(min = 1), inner(regex(pattern = "\\S")))]
        deny: Vec<String>,
    },
}

impl TryFrom<DependencyInput> for DependencyPolicy {
    type Error = anyhow::Error;

    fn try_from(input: DependencyInput) -> Result<Self> {
        fn list(mut values: Vec<String>) -> Result<Vec<String>> {
            ensure!(
                !values.is_empty() && values.iter().all(|s| text(s)),
                "expected a non-empty dependency list"
            );
            values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            values.dedup();
            Ok(values)
        }
        Ok(match input {
            DependencyInput::Policy(Policy::AllowAll) => Self::AllowAll,
            DependencyInput::Policy(Policy::None) => Self::None,
            DependencyInput::Allow { allow } => Self::Allow(list(allow)?),
            DependencyInput::Deny { deny } => Self::Deny(list(deny)?),
        })
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(untagged)]
pub(super) enum RouteInput {
    Name(#[schemars(regex(pattern = "\\S"))] String),
    Route(#[serde(deserialize_with = "object")] ModelRoute),
}

pub(super) fn route<'de, D: Deserializer<'de>>(d: D) -> Result<Option<ModelRoute>, D::Error> {
    let route = match RouteInput::deserialize(d)? {
        RouteInput::Name(model) => ModelRoute {
            model: Some(model),
            ..Default::default()
        },
        RouteInput::Route(route) => route,
    };
    if route == ModelRoute::default() || !route.model.as_deref().is_none_or(text) {
        return Err(D::Error::custom(
            "a model route needs at least one valid setting",
        ));
    }
    Ok(Some(route))
}

pub(super) fn tier<'de, D: Deserializer<'de>>(d: D) -> Result<Option<ContextTier>, D::Error> {
    Ok(Some(match Option::<String>::deserialize(d)?.as_deref() {
        None => ContextTier::Standard,
        Some("long_context") => ContextTier::LongContext,
        _ => return Err(D::Error::custom("expected long_context or null")),
    }))
}

impl Serialize for ContextTier {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Standard => serializer.serialize_none(),
            Self::LongContext => serializer.serialize_str("long_context"),
        }
    }
}

fn text(s: &str) -> bool {
    !s.trim().is_empty() && !s.contains('\0')
}

fn texts(items: &[String]) -> bool {
    items.iter().all(|s| text(s))
}

fn timeout(ms: u32) -> bool {
    (1..=2_147_483_647).contains(&ms)
}

fn valid_language_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+#_-".contains(&b))
}

fn valid_key(key: &str) -> bool {
    key.as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && valid_language_name(key)
        && !key.bytes().any(|b| b.is_ascii_uppercase())
}

fn language(name: &mut String) -> Result<()> {
    *name = name.trim().to_ascii_lowercase();
    ensure!(
        valid_language_name(name),
        "invalid language identifier {name:?}"
    );
    Ok(())
}

fn extension(s: &str) -> bool {
    s.as_bytes()
        .last()
        .is_some_and(|c| c.is_ascii_alphanumeric() || b"_+".contains(c))
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_+.-".contains(&b))
}

fn valid_env(env: &BTreeMap<String, String>, validate: fn(&str) -> bool) -> bool {
    env.iter().all(|(key, value)| {
        key.as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
            && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            && validate(value)
    })
}

fn pattern(s: &str) -> bool {
    text(s)
        && !s.starts_with('/')
        && !s.contains(['\\', '\n'])
        && !s.split('/').any(|part| part == "..")
}

fn exclusions(values: &[String]) -> Result<Vec<String>> {
    let mut set = BTreeSet::new();
    for raw in values {
        ensure!(pattern(raw), "invalid exclusion {raw:?}");
        let s = raw.strip_prefix("./").unwrap_or(raw).trim_end_matches('/');
        if is_glob_path(s) {
            set.insert(s.to_owned());
        } else {
            let dir = if s.contains('/') {
                s.to_owned()
            } else {
                format!("**/{s}")
            };
            set.insert(format!("{dir}/**"));
            set.insert(dir);
        }
    }
    Ok(set.into_iter().collect())
}

fn unique<T: Ord>(items: impl IntoIterator<Item = T>) -> bool {
    let mut set = BTreeSet::new();
    items.into_iter().all(|value| set.insert(value))
}

fn dedup<T: Ord + Clone>(items: &mut Vec<T>) {
    let mut seen = BTreeSet::new();
    items.retain(|value| seen.insert(value.clone()));
}

fn absolute(base: &Path, path: &Path) -> Result<PathBuf> {
    ensure!(path.to_str().is_some_and(text), "expected a nonempty path");
    let mut normalized = PathBuf::new();
    for part in std::path::absolute(base.join(path))?.components() {
        match part {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => (),
            _ => normalized.push(part),
        }
    }
    for ancestor in normalized.ancestors() {
        match ancestor.canonicalize() {
            Ok(mut root) => {
                if ancestor != normalized {
                    ensure!(root.is_dir(), "not a directory: {}", root.display());
                    root.push(normalized.strip_prefix(ancestor)?);
                }
                ensure!(
                    root.to_str().is_some(),
                    "non-UTF-8 path cannot be used in a run identity"
                );
                return Ok(root);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match ancestor.symlink_metadata() {
                    Ok(_) => return Err(error.into()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(e) => return Err(e.into()),
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
    anyhow::bail!("missing filesystem root for {}", path.display())
}

fn contains(parent: &Path, child: &Path) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        let parent = parent.to_str().expect("validated path").to_lowercase();
        let child = child.to_str().expect("validated path").to_lowercase();
        Path::new(&child).starts_with(parent)
    } else {
        child.starts_with(parent)
    }
}

impl Source {
    fn normalize(&mut self, base: &Path) -> Result<()> {
        self.path = absolute(base, &self.path)?;
        ensure!(
            !self.languages.is_empty(),
            "expected at least one source language"
        );
        self.languages.iter_mut().try_for_each(language)?;
        dedup(&mut self.languages);
        ensure!(
            !self.include.is_empty() && self.include.iter().all(|p| pattern(p)),
            "invalid source include"
        );
        self.exclude = exclusions(&self.exclude)?;
        ensure!(
            self.entry_points.iter().all(|p| valid_path(p)) && unique(&self.entry_points),
            "invalid or duplicate entry point"
        );
        ensure!(
            unique(self.assets.iter().map(|a| &a.path)),
            "duplicate asset path"
        );
        let targets = self
            .assets
            .iter()
            .filter(|a| a.role == AssetRole::Deliverable)
            .filter_map(|a| a.target_path.as_ref());
        ensure!(unique(targets), "duplicate asset target");
        self.indexing.exclude = exclusions(&self.indexing.exclude)?;
        for (key, indexer) in &self.indexing.indexers {
            ensure!(valid_key(key), "invalid indexer name: {key}");
            ensure!(
                indexer.command.as_deref().is_none_or(text),
                "invalid indexer command"
            );
            ensure!(
                indexer.timeout_ms.is_none_or(timeout),
                "invalid indexer timeout"
            );
            ensure!(
                indexer
                    .cwd
                    .as_deref()
                    .is_none_or(|p| p == "." || valid_path(p)),
                "invalid indexer cwd"
            );
            ensure!(valid_env(&indexer.env, text), "invalid indexer environment");
            if let Some(args) = &indexer.args {
                ensure!(
                    texts(args) && args.iter().any(|arg| arg.contains("{output}")),
                    "indexer args require {{output}}"
                );
            }
        }
        Ok(())
    }
}

impl Oracle {
    fn resolve_paths(&mut self, base: &Path, state_dir: &Path) -> Result<()> {
        if let Some(paths) = &mut self.readable_paths {
            for path in paths.iter_mut() {
                *path = absolute(base, path)?;
                ensure!(
                    !contains(state_dir, path) && !contains(path, state_dir),
                    "oracle readablePaths cannot overlap stateDir: {}",
                    path.display()
                );
            }
            dedup(paths);
        }
        Ok(())
    }

    fn validate_services(&self) -> Result<()> {
        if let Some(services) = &self.services {
            ensure!(
                self.confinement == OracleConfinement::None
                    || self.network == Some(OracleNetwork::Loopback),
                "confined oracle services require loopback networking"
            );
            ensure!(
                !services.is_empty() && unique(services.iter().map(|s| &s.name)),
                "expected distinct oracle service names"
            );
            for service in services {
                ensure!(
                    valid_id(&service.name)
                        && service.name.starts_with(|c: char| c.is_ascii_alphabetic())
                        && service.name.len() <= 64,
                    "invalid service name"
                );
                ensure!(
                    text(&service.command) && service.ready_timeout_ms.is_none_or(timeout),
                    "invalid service command or timeout"
                );
                ensure!(
                    service
                        .match_filters
                        .as_ref()
                        .is_none_or(|v| !v.is_empty() && texts(v)),
                    "invalid service filters"
                );
            }
        }
        Ok(())
    }
}

impl Agents {
    fn validate(&self) -> Result<()> {
        ensure!(
            self.cli_command.as_deref().is_none_or(text) && texts(&self.extra_args),
            "invalid CLI command or arguments"
        );
        ensure!(valid_env(&self.env, text), "invalid agent environment");
        ensure!(self.concurrency > 0, "concurrency must be positive");
        ensure!(
            timeout(self.timeout_ms)
                && self.inactivity_timeout_ms.is_none_or(timeout)
                && self.progress_timeout_ms.is_none_or(timeout),
            "invalid agent timeout"
        );
        if let Some(e) = &self.models.escalate {
            ensure!(
                e.on_attempt > 0 && e.model.as_deref().is_none_or(text),
                "invalid model escalation"
            );
            ensure!(
                e.model.is_some() || e.effort.is_some() || e.context.is_some(),
                "model escalation requires a route"
            );
        }
        Ok(())
    }
}

impl CustomLanguage {
    fn normalize(&mut self, key: &str) -> Result<()> {
        ensure!(valid_key(key), "invalid language key");
        self.aliases.iter_mut().try_for_each(language)?;
        ensure!(
            self.extensions
                .as_ref()
                .is_none_or(|ext| !ext.is_empty() && ext.iter().all(|s| extension(s))),
            "invalid extensions"
        );
        ensure!(
            self.ignore_patterns.as_deref().is_none_or(texts),
            "invalid ignorePatterns"
        );
        ensure!(
            self.lockfiles
                .as_ref()
                .is_none_or(|files| files.iter().all(|p| valid_path(p))),
            "invalid lockfiles"
        );
        ensure!(
            self.cache_env
                .as_ref()
                .is_none_or(|map| valid_env(map, valid_path)),
            "invalid cacheEnv"
        );
        Ok(())
    }
}

impl Input {
    pub(super) fn resolve(mut self, base: &Path) -> Result<Spec, ConfigurationError> {
        let error = ConfigurationError::new;
        if !valid_id(&self.name) {
            return Err(error("name", "invalid run identifier"));
        }
        if !texts(&self.guidance) {
            return Err(error("guidance", "expected nonempty instructions"));
        }
        if self.planning.max_unit_files == 0 || self.planning.max_unit_lines == 0 {
            return Err(error("planning", "unit limits must be positive"));
        }
        if self
            .budgets
            .token_budget
            .is_some_and(|n| !(1..=9_007_199_254_740_991).contains(&n))
        {
            return Err(error(
                "budgets.tokenBudget",
                "expected a positive safe integer",
            ));
        }
        if !timeout(self.checks.timeout_ms) {
            return Err(error("checks.timeoutMs", "invalid timeout"));
        }
        if self.checks.lint == Lint::Hard
            && self.target.commands.lint == Some(ScopedCommand::Disabled)
        {
            return Err(error(
                "checks.lint",
                "hard lint requires an enabled lint command",
            ));
        }
        let state_dir =
            absolute(base, &self.state_dir).map_err(|e| ConfigurationError::new("stateDir", e))?;
        self.source
            .normalize(base)
            .map_err(|e| ConfigurationError::new("source", e))?;
        language(&mut self.target.language)
            .map_err(|e| ConfigurationError::new("target.language", e))?;
        self.target.path = absolute(base, &self.target.path)
            .map_err(|e| ConfigurationError::new("target.path", e))?;
        if contains(&self.target.path, &self.source.path)
            || contains(&state_dir, &self.source.path)
            || contains(&state_dir, &self.target.path)
            || contains(&self.target.path, &state_dir)
        {
            return Err(error(
                "target.path",
                "source, target and state roots overlap",
            ));
        }
        if let Some(oracle) = &mut self.target.oracle {
            if !text(&oracle.command) || !oracle.timeout_ms.is_none_or(timeout) {
                return Err(error("target.oracle", "invalid oracle command or timeout"));
            }
            oracle
                .resolve_paths(base, &state_dir)
                .map_err(|e| ConfigurationError::new("target.oracle.readablePaths", e))?;
            oracle
                .validate_services()
                .map_err(|e| ConfigurationError::new("target.oracle.services", e))?;
        }
        self.agents
            .validate()
            .map_err(|e| ConfigurationError::new("agents", e))?;
        for (key, pack) in &mut self.languages {
            pack.normalize(key)
                .map_err(|e| ConfigurationError::new(&format!("languages.{key}"), e))?;
        }
        Ok(Spec {
            name: self.name,
            state_dir,
            source: self.source,
            target: self.target,
            guidance: self.guidance,
            dependencies: self.dependencies,
            checks: self.checks,
            planning: self.planning,
            budgets: self.budgets,
            agents: self.agents,
            languages: self.languages,
        })
    }
}

use super::Role;
use crate::config::{Agents, ContextTier, ModelRoute, Models, Runtime, Spec};
use anyhow::{Context, Result, ensure};
use cadre::{Agent, Launch, OutputRequest, Policy, Tool};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
};

fn route(models: &Models, role: Role, attempt: u32) -> ModelRoute {
    let mut result = models.default.clone().unwrap_or_default();
    let by_role = match role {
        Role::Planner => &models.planner,
        Role::Worker => &models.worker,
        Role::Reviewer => &models.reviewer,
    };
    if let Some(route) = by_role {
        result.model = route.model.clone().or(result.model);
        result.effort = route.effort.or(result.effort);
        result.context = route.context.or(result.context);
    }
    if let Some(escalation) = &models.escalate
        && attempt >= escalation.on_attempt
    {
        result.model = escalation.model.clone().or(result.model);
        result.effort = escalation.effort.or(result.effort);
        result.context = escalation.context.or(result.context);
    }
    result
}

fn executable(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    metadata.is_file()
}

fn resolve(agents: &Agents) -> Result<PathBuf> {
    let default = match agents.runtime {
        Runtime::Copilot => "copilot",
        Runtime::Antigravity => "agy",
        Runtime::Deepseek => "dsh",
        Runtime::ClaudeCode => "claude-agent-acp",
    };
    let command = agents.cli_command.as_deref().unwrap_or(default);
    let name = Path::new(command);
    ensure!(
        agents.runtime != Runtime::ClaudeCode || name.file_stem().is_none_or(|s| s != "claude"),
        "stock Claude Code does not implement ACP; a Cadre-compatible ACP bridge is required"
    );
    let path = if name.components().count() > 1 {
        executable(name).then(|| name.to_owned())
    } else {
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .map(|dir| dir.join(name))
            .map(|path| {
                if cfg!(windows) && path.extension().is_none() {
                    path.with_extension("exe")
                } else {
                    path
                }
            })
            .find(|path| executable(path))
    };
    Ok(path
        .with_context(|| format!("missing agent executable: {command}"))?
        .canonicalize()?)
}

fn checked(agents: &Agents) -> Result<PathBuf> {
    ensure!(
        agents.timeout_ms <= 3_600_000
            && agents.inactivity_timeout_ms.is_none_or(|n| n <= 3_600_000),
        "Cadre agent deadlines cannot exceed one hour"
    );
    ensure!(
        agents.progress_timeout_ms.is_none(),
        "Cadre ACP does not support progressTimeoutMs"
    );
    ensure!(
        !agents.extra_args.iter().any(|arg| matches!(
            arg.split('=').next().unwrap_or_default(),
            "--dangerously-skip-permissions"
                | "--allow-all"
                | "--allow-all-tools"
                | "--allow-tool"
                | "--yolo"
        )),
        "agent extraArgs may not bypass ACP permission checks"
    );
    for role in [Role::Planner, Role::Worker, Role::Reviewer] {
        for attempt in [1, u32::MAX] {
            prepare(agents, role, attempt)?;
        }
    }
    resolve(agents)
}

pub fn preflight(spec: &Spec) -> Result<Value> {
    checked(&spec.agents)?;
    Ok(
        json!({"runtime":spec.agents.runtime, "version":null, "protocol":"acp", "capabilitiesVerified":false}),
    )
}

pub fn configure(spec: &Spec, policy: &mut Policy) -> Result<()> {
    let executable = checked(&spec.agents)?;
    let snapshot = policy
        .inputs
        .get("source")
        .context("missing bound source snapshot")?;
    ensure!(
        snapshot.is_dir()
            && [&spec.source.path, &spec.state_dir, &spec.target.path]
                .iter()
                .all(|path| !path.starts_with(snapshot))
            && policy.inputs.get("lore").is_some_and(|path| path.is_file()),
        "agents require an isolated snapshot and Lore database"
    );
    ensure!(
        policy.tool.is_none() && policy.environment.is_empty(),
        "agents require named tool grants"
    );
    let mut environment = spec.agents.env.clone();
    if spec.checks.offline {
        environment.extend(crate::languages::target(spec)?.offline);
    }
    let tool = Tool {
        executable,
        environment,
    };
    ensure!(
        policy.tools.insert("agent".into(), tool).is_none(),
        "duplicate agent tool grant"
    );
    super::prompt::configure(spec, policy)
}

pub(super) struct Request {
    pub launch: Launch,
    pub agent: Agent,
    pub model: String,
}

pub(super) fn prepare(agents: &Agents, role: Role, attempt: u32) -> Result<Request> {
    let route = route(&agents.models, role, attempt);
    let writable = role == Role::Worker;
    let name = agents.runtime.to_string();
    let mut args = match agents.runtime {
        Runtime::Copilot => vec![
            "--acp",
            "--no-custom-instructions",
            "--disable-builtin-mcps",
            "--excluded-tools=task",
        ],
        Runtime::Antigravity => vec!["acp", "--stdio", "--disable-telemetry"],
        Runtime::Deepseek => vec!["--profile", "acp"],
        Runtime::ClaudeCode => vec![],
    }
    .into_iter()
    .map(String::from)
    .collect::<Vec<_>>();
    args.extend(agents.extra_args.iter().cloned());
    if agents.runtime == Runtime::Copilot {
        if !writable {
            args.extend([
                "--deny-tool=shell".to_owned(),
                "--deny-tool=write".to_owned(),
            ]);
        }
        if let Some(model) = &route.model {
            args.extend(["--model".into(), model.clone()]);
        }
        if let Some(effort) = route.effort {
            args.extend([
                "--reasoning-effort".into(),
                serde_json::to_value(effort)?
                    .as_str()
                    .context("invalid effort")?
                    .to_owned(),
            ]);
        }
        if let Some(context) = route.context {
            let tier = match context {
                ContextTier::LongContext => "long_context",
                ContextTier::Standard => "default",
            };
            args.extend(["--context".into(), tier.into()]);
        }
    } else {
        ensure!(
            route.model.is_none()
                && route.effort.is_none()
                && route.context != Some(ContextTier::LongContext),
            "Cadre ACP cannot select model, effort or context for {name}; use a preconfigured ACP executable or Copilot"
        );
    }
    let mut launch = Launch::tool("agent", args);
    launch.writable = Some(writable);
    launch.network = Some(true);
    launch.timeout_ms = Some(agents.timeout_ms);
    launch.inputs = vec!["source".into(), "lore".into()];
    let mut allow = vec!["read".into()];
    let mut deny = vec!["delegate".into(), "agent".into()];
    let edits = ["edit", "delete", "move", "execute", "write", "shell"].map(String::from);
    if writable {
        allow.extend(edits);
    } else {
        deny.extend(edits);
    }
    let agent = Agent {
        output: Some(OutputRequest::Text {
            max_bytes: 8 * 1024 * 1024,
        }),
        quota_key: Some(name.clone()),
        inactivity_ms: agents.inactivity_timeout_ms,
        allow,
        deny,
        ..Default::default()
    };
    Ok(Request {
        launch,
        agent,
        model: route.model.unwrap_or_else(|| format!("{name}:default")),
    })
}

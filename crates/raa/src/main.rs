mod cli;

use std::io::{self, IsTerminal, Write};
use std::net::Ipv4Addr;
use std::process::{ExitCode, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, error::ErrorKind};
use cli::{Action, Cli, Command, Run};
use raa::config::{ConfigurationError, Spec};
use raa::{backend, observe};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[tokio::main]
async fn main() -> ExitCode {
    let args = match Cli::try_parse() {
        Ok(args) => args,
        Err(error) if error.kind() == ErrorKind::DisplayVersion => {
            return finish(
                writeln!(io::stdout(), "{}", env!("CARGO_PKG_VERSION")).map_err(Into::into),
                false,
            );
        }
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::ValueValidation | ErrorKind::InvalidValue | ErrorKind::ArgumentConflict
            ) =>
        {
            let json = !io::stdout().is_terminal() || std::env::args_os().any(|s| s == "--json");
            return fail(error.into(), json, 1);
        }
        Err(error) => {
            return match error.print() {
                Ok(()) if error.use_stderr() => ExitCode::FAILURE,
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => fail(e.into(), false, 1),
            };
        }
    };
    let json = args.json || !io::stdout().is_terminal();
    let cancel = CancellationToken::new();
    let work = execute(&args, json, cancel.clone());
    if matches!(args.command, Command::LoreMcp { .. }) {
        return finish(work.await, json);
    }
    tokio::pin!(work);
    tokio::select! {
        biased;
        signal = interrupt() => {
            cancel.cancel();
            let result = work.await;
            let (code, name) = match signal {
                Ok(signal) => signal,
                Err(error) => return fail(error.into(), json, 1),
            };
            if matches!(args.command, Command::Ui { .. }) {
                return finish(result, json);
            }
            let error = anyhow!("Cancelled by {name}; use resume to continue");
            fail(match result {
                Ok(()) => error,
                Err(cause) => cause.context(error),
            }, json, code)
        }
        result = &mut work => finish(result, json),
    }
}

async fn interrupt() -> io::Result<(u8, &'static str)> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        let mut int = signal(SignalKind::interrupt())?;
        tokio::select! {
            _ = term.recv() => Ok((143, "SIGTERM")),
            _ = int.recv() => Ok((130, "SIGINT")),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await?;
        Ok((130, "SIGINT"))
    }
}

fn finish(result: Result<()>, json: bool) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => fail(error, json, 1),
    }
}

fn fail(error: anyhow::Error, json: bool, code: u8) -> ExitCode {
    if let Some(config) = error.downcast_ref::<ConfigurationError>() {
        if json {
            eprintln!(
                "{}",
                json!({"code":"INVALID_CONFIGURATION","issues":config.issues,"error":error.to_string()})
            );
        } else {
            eprintln!("✗ Invalid configuration:");
            for issue in &config.issues {
                let path = if issue.path.is_empty() {
                    "(root)".to_owned()
                } else {
                    issue.path.join(".")
                };
                eprintln!("  - {path}: {}", issue.message);
            }
        }
    } else if json {
        eprintln!("{}", json!({"error":format!("{error:#}")}));
    } else {
        eprintln!("✗ {error:#}");
    }
    ExitCode::from(code)
}

async fn execute(args: &Cli, json: bool, cancel: CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Ok(());
    }
    match &args.command {
        Command::Ui {
            port,
            open,
            read_only,
        } => {
            let spec = Spec::load(&args.config)?;
            let (listener, _) = dashboard(*port, *open, false).await?;
            observe::serve(listener, spec, *read_only, cancel).await
        }
        Command::Backend(action) => {
            let (name, input) = action.request()?;
            let spec = Spec::load(&args.config)?;
            let output = if let Some(run) = action.lifecycle() {
                lifecycle(spec, name, input, run, json, cancel.clone()).await?
            } else {
                backend::command(spec, name, input, cancel.clone()).await?
            };
            if cancel.is_cancelled() {
                return Ok(());
            }
            if json && (args.json || !matches!(action, Action::Report)) {
                writeln!(io::stdout(), "{output:#}")?;
            } else {
                writeln!(io::stdout(), "{}", action.human(&output))?;
            }
            Ok(())
        }
        Command::LoreMcp { path } => {
            lore_mcp::serve_stdio(lore::Index::open(path)?).await?;
            Ok(())
        }
    }
}

async fn dashboard(port: u16, open: bool, attached: bool) -> Result<(TcpListener, String)> {
    if !cfg!(feature = "ui") {
        bail!("This build does not include the workbench; build with --features ui");
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let url = format!("http://{}", listener.local_addr()?);
    if attached {
        eprintln!("Dashboard: {url}");
    } else {
        writeln!(io::stdout(), "{url}")?;
    }
    if open {
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else if cfg!(windows) {
            "explorer"
        } else {
            "xdg-open"
        };
        if let Err(error) = tokio::process::Command::new(opener)
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            eprintln!("{}", json!({"error":error.to_string()}));
        }
    }
    Ok((listener, url))
}

async fn lifecycle(
    spec: Spec,
    name: &str,
    input: Value,
    run: &Run,
    json: bool,
    cancel: CancellationToken,
) -> Result<Value> {
    let shutdown = cancel.child_token();
    let dashboard = if run.ui {
        Some(dashboard(run.ui_port, run.open, true).await?)
    } else {
        None
    };
    let (listener, url) = dashboard.unzip();
    let monitor = async {
        let mut last = String::new();
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            match observe::summary(&spec) {
                Ok(summary) => {
                    let line = cli::progress(&summary, url.as_deref());
                    if last != line {
                        eprintln!("{line}");
                        last = line;
                    }
                }
                Err(error) => eprintln!("Lifecycle status poll failed: {error:#}"),
            }
        }
    };
    let server = async {
        if let Some(listener) = listener {
            observe::serve(listener, spec.clone(), true, shutdown.clone()).await
        } else {
            shutdown.cancelled().await;
            Ok(())
        }
    };
    let work = backend::command(spec.clone(), name, input, cancel.clone());
    tokio::pin!(server, work);
    let (result, stopped) = tokio::select! {
        response = &mut work => {
            shutdown.cancel();
            (response, server.await)
        }
        stopped = &mut server => {
            cancel.cancel();
            (work.await, stopped)
        }
        _ = monitor, if !json => unreachable!(),
    };
    match (result, stopped) {
        (Err(primary), Err(cleanup)) => {
            Err(primary.context(format!("Dashboard failed: {cleanup:#}")))
        }
        (result, Ok(())) => result,
        (Ok(_), Err(error)) => Err(error).context("Dashboard failed"),
    }
}

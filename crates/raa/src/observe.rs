use crate::config::Spec;
use anyhow::{Result, ensure};
use serde_json::Value;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[cfg(feature = "ui")]
mod dashboard;
#[cfg(feature = "ui")]
mod http;
mod projection;
mod read_model;
mod reports;
mod stages;

pub use read_model::{summary, task_context};
pub use reports::{markdown, report, write_reports};

pub fn inspect(spec: &Spec, view: Option<&str>, id: Option<&str>) -> Result<Value> {
    ensure!(
        id.is_none() || view == Some("attempt"),
        "Unexpected inspection id"
    );
    match view {
        None => Ok(projection::snapshot(spec)?.0),
        Some("attempt") => {
            let id = number(id.unwrap_or_default(), 1)?;
            read_model::attempt(spec, id)?.ok_or_else(|| anyhow::anyhow!("Unknown attempt: {id}"))
        }
        Some(view) => read_model::inspect(spec, view),
    }
}

fn number(value: &str, min: i64) -> Result<i64> {
    let n = value.parse::<i64>()?;
    ensure!(
        (min..=9_007_199_254_740_991).contains(&n) && value == n.to_string(),
        "Invalid integer"
    );
    Ok(n)
}

pub async fn serve(
    listener: TcpListener,
    spec: Spec,
    read_only: bool,
    shutdown: CancellationToken,
) -> Result<()> {
    #[cfg(feature = "ui")]
    {
        http::serve(listener, spec, read_only, shutdown).await
    }
    #[cfg(not(feature = "ui"))]
    {
        let _ = (listener, spec, read_only, shutdown);
        anyhow::bail!("Dashboard unavailable: build raa with the ui feature")
    }
}

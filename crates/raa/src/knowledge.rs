mod context;
mod plan;
mod selection;
mod snapshot;

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::Result;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::config::Spec;

pub use plan::{expand_unit, validate, validate_locked};
pub use selection::expand;
pub use snapshot::open_bound;

#[derive(Clone, Debug)]
pub struct Source {
    pub root: PathBuf,
    pub db_path: PathBuf,
    pub fingerprint: String,
    pub manifest: String,
    pub files: Vec<String>,
    pub lines: BTreeMap<String, u32>,
    pub deliverables: BTreeMap<String, String>,
}

pub fn probe(spec: &Spec, skip_index: bool) -> Result<Value> {
    let selected = selection::select(spec, skip_index, &lore::CancellationToken::new())?;
    let commands = selected
        .effective
        .iter()
        .map(|indexer| &indexer.command)
        .collect::<std::collections::BTreeSet<_>>();
    Ok(json!({"selectedFiles":selected.files.len(),"indexers":commands}))
}

struct CancelBuild(lore::CancellationToken);

impl Drop for CancelBuild {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub async fn bind(
    spec: &Spec,
    expected: Option<(&str, &str)>,
    cancel: Arc<AtomicBool>,
) -> Result<Source> {
    static BUILDS: Semaphore = Semaphore::const_new(4);
    let guard = CancelBuild(lore::CancellationToken::new());
    let token = guard.0.clone();
    let spec = spec.clone();
    let expected = expected.map(|(id, manifest)| (id.to_owned(), manifest.to_owned()));
    let mut poll = tokio::time::interval(Duration::from_millis(25));
    let permit = loop {
        if cancel.load(Ordering::Acquire) {
            return Err(lore::Error::Cancelled.into());
        }
        tokio::select! {
            permit = BUILDS.acquire() => break permit?,
            _ = poll.tick() => {}
        }
    };
    let flag = cancel.clone();
    let mut work = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        snapshot::bind(&spec, expected, &token, &flag)
    });
    loop {
        tokio::select! {
            result = &mut work => return result?,
            _ = poll.tick() => if cancel.load(Ordering::Acquire) {
                guard.0.cancel();
                return work.await?;
            }
        }
    }
}

fn check_cancelled(cancel: &lore::CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(lore::Error::Cancelled.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;

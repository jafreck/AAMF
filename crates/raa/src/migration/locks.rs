use crate::{backend::Cancelled, domain::paths_overlap};
use anyhow::{Result, bail};
use std::sync::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(super) struct FileLockManager {
    held: Mutex<Vec<Vec<String>>>,
    changed: Notify,
}

pub(super) struct Guard<'a> {
    locks: &'a FileLockManager,
    paths: &'a [String],
}

impl FileLockManager {
    pub async fn acquire<'a>(
        &'a self,
        paths: &'a [String],
        cancel: &CancellationToken,
    ) -> Result<Guard<'a>> {
        loop {
            let changed = self.changed.notified();
            {
                let mut held = self.held.lock().expect("path lock poisoned");
                if !held
                    .iter()
                    .flatten()
                    .any(|path| paths.iter().any(|p| paths_overlap(p, path)))
                {
                    held.push(paths.to_vec());
                    return Ok(Guard { locks: self, paths });
                }
            }
            tokio::select! {
                _=changed=>(),
                _=cancel.cancelled()=>bail!(Cancelled),
            }
        }
    }
}

impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.locks
            .held
            .lock()
            .expect("path lock poisoned")
            .retain(|p| p != self.paths);
        self.locks.changed.notify_waiters();
    }
}

#[derive(Default)]
pub(super) struct CommitQueue(tokio::sync::Mutex<()>);

impl CommitQueue {
    pub async fn enter(
        &self,
        cancel: &CancellationToken,
    ) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        tokio::select! {
            biased;
            _=cancel.cancelled()=>bail!(Cancelled),
            guard=self.0.lock()=>Ok(guard),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn overlapping_paths_wait_but_unrelated_writes_proceed() {
        let locks = FileLockManager::default();
        let token = CancellationToken::new();
        let root = vec!["a".into()];
        let files = vec!["a/b".into(), "c".into()];
        let other = vec!["ab".into()];
        let guard = locks.acquire(&root, &token).await.unwrap();
        let _independent = locks.acquire(&other, &token).await.unwrap();
        let cancelled = token.child_token();
        cancelled.cancel();
        assert!(locks.acquire(&files, &cancelled).await.is_err());
        drop(guard);
        locks.acquire(&files, &token).await.unwrap();
    }
}

use anyhow::{Context, Result, ensure};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::{env, thread};

#[derive(Clone)]
pub(super) struct Repository {
    pub root: PathBuf,
    pub index: Option<PathBuf>,
}

fn drain(stream: impl Read) -> std::io::Result<Vec<u8>> {
    const LIMIT: u64 = 512 * 1024 * 1024;
    let mut bytes = Vec::new();
    stream.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(std::io::Error::other("Git output exceeded 512 MiB"));
    }
    Ok(bytes)
}

impl Repository {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.into(),
            index: None,
        }
    }

    pub fn invoke(
        &self,
        args: &[&str],
        input: &[u8],
        accepted: &[i32],
    ) -> Result<(ExitStatus, Vec<u8>)> {
        let sink = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut cmd = Command::new("git");
        cmd.current_dir(&self.root)
            .env_clear()
            .env("PATH", env::var_os("PATH").context("missing PATH")?)
            .env("LC_ALL", "C")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", sink)
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_DIR", self.root.join(".git"))
            .args([
                "--literal-pathspecs",
                "-c",
                &format!("core.hooksPath={sink}"),
                "-c",
                &format!("core.attributesFile={sink}"),
                "-c",
                "gc.auto=0",
                "-c",
                "maintenance.auto=false",
                "-c",
                "core.splitIndex=false",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.ignoreCase=false",
                "-c",
                "core.sparseCheckout=false",
                "-c",
                "commit.gpgSign=false",
                "-c",
                "protocol.allow=never",
                "-c",
                "i18n.commitEncoding=UTF-8",
            ])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for role in ["AUTHOR", "COMMITTER"] {
            cmd.env(format!("GIT_{role}_NAME"), "RAA Migration Bot")
                .env(format!("GIT_{role}_EMAIL"), "raa@local.invalid")
                .env(format!("GIT_{role}_DATE"), "@946684800 +0000");
        }
        if let Some(path) = &self.index {
            cmd.env("GIT_INDEX_FILE", path);
        }
        let mut child = cmd.spawn().context("launch git")?;
        let mut stdin = child.stdin.take().context("missing Git stdin")?;
        let stdout = child.stdout.take().context("missing Git stdout")?;
        let stderr = child.stderr.take().context("missing Git stderr")?;
        thread::scope(|scope| {
            let out = scope.spawn(|| drain(stdout));
            let err = scope.spawn(|| drain(stderr));
            let written = stdin.write_all(input);
            drop(stdin);
            let status = child.wait()?;
            let output = out
                .join()
                .map_err(|_| anyhow::anyhow!("Git stdout reader failed"))??;
            let errors = err
                .join()
                .map_err(|_| anyhow::anyhow!("Git stderr reader failed"))??;
            ensure!(
                status.success() || status.code().is_some_and(|code| accepted.contains(&code)),
                "git {} ({status}): {}",
                args[0],
                String::from_utf8_lossy(&errors).trim()
            );
            written?;
            Ok((status, output))
        })
    }

    pub fn bytes(&self, args: &[&str], input: &[u8]) -> Result<Vec<u8>> {
        Ok(self.invoke(args, input, &[])?.1)
    }

    pub fn text(&self, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8(self.bytes(args, &[])?)?
            .trim_end_matches('\n')
            .into())
    }
}

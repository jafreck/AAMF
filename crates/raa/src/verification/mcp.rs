use super::{Options, run, sandbox};
use crate::config::Spec;
use anyhow::{Context as _, Result, ensure};
use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Json, Response, Sse, sse::Event},
    routing::post,
};
use cadre::{Context, Info};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    convert::Infallible,
    fs::File,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, mpsc, oneshot},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_READ: usize = 64 * 1024;
const SUFFIX: &str = "... [line truncated]";

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    log_dir: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Slice {
    log_dir: Option<PathBuf>,
    file: String,
    offset_line: Option<usize>,
    limit_lines: Option<usize>,
    contains: Option<String>,
}

fn open(dir: &Path, name: &str) -> Result<File> {
    ensure!(
        matches!(name, "stdout" | "stderr"),
        "not a recorded command stream"
    );
    let path = dir.join(name);
    ensure!(
        path.symlink_metadata()?.is_file() && path.canonicalize()? == path,
        "not a regular log"
    );
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "not a regular log");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(metadata.nlink() == 1, "linked log");
    }
    Ok(file)
}

fn read(dir: &Path, args: &Slice) -> Result<Value> {
    let offset = args.offset_line.unwrap_or(1);
    let limit = args.limit_lines.unwrap_or(200);
    ensure!(
        offset > 0 && (1..=500).contains(&limit),
        "invalid log slice"
    );
    let mut reader = BufReader::new(open(dir, &args.file)?);
    let (mut total, mut matched, mut returned) = (0usize, 0usize, 0usize);
    let mut content = String::new();
    let mut line = Vec::new();
    let mut truncated = false;
    loop {
        line.clear();
        let size = reader
            .by_ref()
            .take((MAX_READ + 2) as u64)
            .read_until(b'\n', &mut line)?;
        if size == 0 {
            break;
        }
        total += 1;
        let overlong = !line.ends_with(b"\n") && size > MAX_READ;
        if overlong {
            reader.skip_until(b'\n')?;
        }
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end_matches(['\r', '\n']);
        if args.contains.as_ref().is_some_and(|s| !line.contains(s)) {
            ensure!(!overlong, "cannot search an oversized oracle log line");
            continue;
        }
        matched += 1;
        if matched < offset {
            continue;
        }
        let formatted = if args.contains.is_some() {
            format!("L{total}: {line}")
        } else {
            line.to_owned()
        };
        if returned == limit
            || content.len() + usize::from(returned > 0) + formatted.len() > MAX_READ
            || overlong
        {
            truncated = true;
            if returned == 0 {
                content
                    .push_str(&formatted[..formatted.floor_char_boundary(MAX_READ - SUFFIX.len())]);
                content.push_str(SUFFIX);
                returned += 1;
            }
            break;
        }
        if returned > 0 {
            content.push('\n');
        }
        content.push_str(&formatted);
        returned += 1;
    }
    Ok(
        json!({"logDir":dir,"file":args.file,"offsetLine":offset,"returnedLines":returned,
        "truncated":truncated,"content":content,"totalLines":(!truncated).then_some(total),
        "matchedLines":(!truncated).then_some(matched)}),
    )
}

fn definitions() -> Value {
    let path = json!({"type":"string","minLength":1});
    let flag = json!({"type":"boolean"});
    json!({"tools":[
        {"name":"verify_workspace","description":"Run isolated diagnostic workspace checks. Filtered results cannot satisfy the final gate.",
            "inputSchema":{"type":"object","additionalProperties":false,"properties":{
                "includeTest":flag,"includeLint":flag,"includeOracle":flag,
                "oracleFilter":{"type":"string","pattern":"^[A-Za-z0-9_.:/-]{1,128}$"}}}},
        {"name":"list_oracle_logs","description":"List retained oracle streams for this repair.",
            "inputSchema":{"type":"object","additionalProperties":false,"properties":{"logDir":path}}},
        {"name":"read_oracle_log","description":"Read bounded lines of a retained oracle stream.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["file"],"properties":{
                "logDir":path,"file":path,"offsetLine":{"type":"integer","minimum":1},
                "limitLines":{"type":"integer","minimum":1,"maximum":500},"contains":{"type":"string"}}}}
    ]})
}

struct Request {
    options: Options,
    reply: oneshot::Sender<Result<Vec<Value>>>,
}

struct Runtime {
    expected: [u8; 32],
    logs: Mutex<Vec<PathBuf>>,
    requests: mpsc::Sender<Request>,
    stop: CancellationToken,
}

impl Runtime {
    fn authorized(&self, headers: &HeaderMap) -> bool {
        headers.get(header::AUTHORIZATION).is_some_and(|header| {
            let digest: [u8; 32] = Sha256::digest(header.as_bytes()).into();
            digest == self.expected
        })
    }

    async fn log(&self, requested: Option<&Path>) -> Result<PathBuf> {
        let dirs = self.logs.lock().await;
        dirs.iter()
            .rev()
            .find(|path| requested.is_none_or(|dir| dir == path.as_path()))
            .cloned()
            .context("no permitted oracle log directory")
    }

    async fn tool(&self, name: &str, args: Value) -> Result<Value> {
        match name {
            "verify_workspace" => {
                let options: Options = serde_json::from_value(args)?;
                if let Some(filter) = &options.oracle_filter {
                    ensure!(
                        (1..=128).contains(&filter.len())
                            && filter
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || b"_.:/-".contains(&c)),
                        "invalid oracle filter"
                    );
                }
                let (reply, response) = oneshot::channel();
                self.requests
                    .send(Request { options, reply })
                    .await
                    .map_err(|_| anyhow::anyhow!("verification server closed"))?;
                let checks = response.await??;
                let passed = checks
                    .iter()
                    .all(|check| check["passed"] == true || check["severity"] != "hard");
                let mut logs = self.logs.lock().await;
                for check in &checks {
                    if let Some(dir) = check["logDir"].as_str() {
                        logs.push(PathBuf::from(dir));
                    }
                }
                Ok(json!({"passed":passed,"checks":checks}))
            }
            "list_oracle_logs" => {
                let args: List = serde_json::from_value(args)?;
                let dir = self.log(args.log_dir.as_deref()).await?;
                let mut files = Vec::new();
                for name in ["stderr", "stdout"] {
                    files.push(json!({"path":name,"bytes":open(&dir,name)?.metadata()?.len()}));
                }
                Ok(json!({"logDir":dir,"files":files}))
            }
            _ => {
                let args: Slice = serde_json::from_value(args)?;
                let dir = self.log(args.log_dir.as_deref()).await?;
                tokio::task::spawn_blocking(move || read(&dir, &args)).await?
            }
        }
    }

    async fn rpc(&self, body: Value) -> Value {
        let id = &body["id"];
        let error = |code, message: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}});
        if body["jsonrpc"] != "2.0"
            || !body["method"].is_string()
            || !(id.is_string() || id.is_null() || id.is_number())
            || body.get("params").is_some_and(|p| !p.is_object())
        {
            return error(-32600, "Invalid JSON-RPC request");
        }
        let params = &body["params"];
        let result = match body["method"].as_str() {
            Some("initialize") => {
                let version = params["protocolVersion"]
                    .as_str()
                    .filter(|v| matches!(*v, "2024-11-05" | "2025-06-18"))
                    .unwrap_or("2025-03-26");
                json!({"protocolVersion":version,"capabilities":{"tools":{}},
                       "serverInfo":{"name":"raa-verify","version":env!("CARGO_PKG_VERSION")}})
            }
            Some("ping") => json!({}),
            Some("tools/list") => definitions(),
            Some("tools/call") => {
                let Some(name @ ("verify_workspace" | "list_oracle_logs" | "read_oracle_log")) =
                    params["name"].as_str()
                else {
                    return error(-32601, "Unknown tool");
                };
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let result = self.tool(name, args).await;
                let failed = result.is_err();
                let payload = result.unwrap_or_else(|error| json!({"error":format!("{error:#}")}));
                json!({"content":[{"type":"text","text":payload.to_string()}],"isError":failed})
            }
            _ => return error(-32601, "Method not found"),
        };
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }
}

async fn dispatch(State(state): State<Arc<Runtime>>, headers: HeaderMap, bytes: Bytes) -> Response {
    if !state.authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}),
            ),
        )
            .into_response();
    };
    if body.get("id").is_none() && body["jsonrpc"] == "2.0" && body["method"].is_string() {
        return StatusCode::ACCEPTED.into_response();
    }
    if body["method"] == "tools/call"
        && body["params"]["name"] == "verify_workspace"
        && headers
            .get(header::ACCEPT)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|h| h.contains("text/event-stream"))
    {
        let token = body["params"]["_meta"]["progressToken"].clone();
        let stream = async_stream::stream! {
            let mut timer = tokio::time::interval(Duration::from_secs(15));
            let response = state.rpc(body);
            tokio::pin!(response);
            let mut progress = 0;
            loop {
                tokio::select! {
                    _ = state.stop.cancelled() => break,
                    _ = timer.tick() => {
                        progress+=1;
                        let event = if token.is_number() || token.is_string() {
                            Event::default().data(json!({"jsonrpc":"2.0","method":"notifications/progress",
                                "params":{"progressToken":token,"progress":progress,"message":"Verification in progress"}}).to_string())
                        } else {Event::default().comment("keepalive")};
                        yield Ok::<_,Infallible>(event);
                    }
                    value = &mut response => {
                        yield Ok(Event::default().data(value.to_string()));
                        break;
                    }
                }
            }
        };
        return Sse::new(stream).into_response();
    }
    Json(state.rpc(body).await).into_response()
}

async fn delete(State(state): State<Arc<Runtime>>, headers: HeaderMap) -> StatusCode {
    if state.authorized(&headers) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::UNAUTHORIZED
    }
}

pub struct Server {
    pub url: String,
    pub authorization: String,
    stop: CancellationToken,
    server: JoinHandle<std::io::Result<()>>,
    worker: JoinHandle<()>,
}

impl Server {
    pub async fn start(
        ctx: Arc<Context>,
        lease: Arc<Info>,
        spec: Spec,
        logs: Vec<PathBuf>,
    ) -> Result<Self> {
        for path in &logs {
            ensure!(
                path.parent()
                    .is_some_and(|dir| dir == sandbox::directory(&spec))
                    && path.extension().is_some_and(|ext| ext == "command")
                    && path.canonicalize()? == *path,
                "not a permitted command log"
            );
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let url = format!("http://{}/mcp", listener.local_addr()?);
        let authorization = format!(
            "Bearer {}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let stop = CancellationToken::new();
        let (requests, mut receiver) = mpsc::channel::<Request>(8);
        let state = Arc::new(Runtime {
            expected: Sha256::digest(authorization.as_bytes()).into(),
            logs: Mutex::new(logs),
            requests,
            stop: stop.clone(),
        });
        let app = Router::new()
            .route("/mcp", post(dispatch).delete(delete))
            .layer(DefaultBodyLimit::max(256 * 1024))
            .with_state(state);
        let shutdown = stop.clone().cancelled_owned();
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(shutdown)
                .await
        });
        let cancelled = stop.clone();
        let worker = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = cancelled.cancelled() => break,
                    request = receiver.recv() => {
                        let Some(request) = request else {break};
                        if !request.reply.is_closed() {
                            let result = run(&ctx,&lease,&spec,"workspace",None,Some(&request.options)).await;
                            let _ = request.reply.send(result);
                        }
                    }
                }
            }
        });
        Ok(Self {
            url,
            authorization,
            stop,
            server,
            worker,
        })
    }

    pub async fn close(mut self) -> Result<()> {
        self.stop.cancel();
        let (server, worker) = tokio::join!(&mut self.server, &mut self.worker);
        worker?;
        server??;
        Ok(())
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bearer_and_requested_versions_are_scoped_to_the_repair() -> Result<()> {
        let (requests, _receiver) = mpsc::channel(1);
        let state = Runtime {
            expected: Sha256::digest(b"Bearer token").into(),
            logs: Mutex::new(Vec::new()),
            requests,
            stop: CancellationToken::new(),
        };
        let mut headers = HeaderMap::new();
        assert!(!state.authorized(&headers));
        headers.insert(header::AUTHORIZATION, "Bearer other".parse()?);
        assert!(!state.authorized(&headers));
        headers.insert(header::AUTHORIZATION, "Bearer token".parse()?);
        assert!(state.authorized(&headers));
        for (request, expected) in [("2025-06-18", "2025-06-18"), ("new", "2025-03-26")] {
            let reply = state.rpc(json!({"jsonrpc":"2.0","method":"initialize","id":1,"params":{"protocolVersion":request}})).await;
            assert_eq!(reply["result"]["protocolVersion"], expected);
        }
        assert!(
            state
                .tool("verify_workspace", json!({"oracleFilter":"bad;filter"}))
                .await
                .is_err()
        );
        assert!(
            state
                .tool("list_oracle_logs", json!({"logDir":"."}))
                .await
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn bounded_permitted_log_slices_preserve_matching_line_numbers() -> Result<()> {
        let dir = tempfile::tempdir_in(".")?;
        let root = dir.path().canonicalize()?;
        let path = root.join("stdout");
        std::fs::write(&path, "match\njunk\nmatch2\nmatch3\n")?;
        let args: Slice = serde_json::from_value(
            json!({"file":"stdout","offsetLine":2,"limitLines":1,"contains":"match"}),
        )?;
        let slice = read(&root, &args)?;
        assert_eq!(slice["content"], "L3: match2");
        assert!(slice["totalLines"].is_null() && slice["truncated"] == true);
        std::fs::write(&path, "😃".repeat(32000))?;
        let slice = read(&root, &serde_json::from_value(json!({"file":"stdout"}))?)?;
        assert!(
            slice["content"]
                .as_str()
                .is_some_and(|s| s.len() <= MAX_READ && s.ends_with(SUFFIX))
        );
        assert!(open(&root, "../stdout").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("stdout", root.join("stderr"))?;
            assert!(open(&root, "stderr").is_err());
        }
        dir.close()?;
        Ok(())
    }
}

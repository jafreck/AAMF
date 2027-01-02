mod controls;
use super::{dashboard::Ownership, number, projection, read_model};
use crate::{
    config::Spec,
    domain::{valid_id, valid_path},
};
use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Query, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{
        Html, IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
};
use controls::Controls;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{Semaphore, watch},
    time,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const JS: &[u8] = include_bytes!("../../../../web/dist/app.js");
const CSS: &[u8] = include_bytes!("../../../../web/dist/app.css");
static JS_ETAG: LazyLock<String> = LazyLock::new(|| etag(JS));
static CSS_ETAG: LazyLock<String> = LazyLock::new(|| etag(CSS));
fn etag(bytes: &[u8]) -> String {
    format!("\"{}\"", &format!("{:x}", Sha256::digest(bytes))[..16])
}

struct App {
    spec: Spec,
    hosts: [String; 2],
    token: String,
    control: Controls,
    shutdown: CancellationToken,
    reads: Arc<Semaphore>,
    invalidations: watch::Sender<Value>,
}

impl App {
    async fn read<T: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&Spec) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let app = Arc::clone(self);
        let permit = app.reads.clone().acquire_owned().await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            f(&app.spec)
        })
        .await?
    }

    fn allowed(&self, headers: &HeaderMap) -> bool {
        let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        self.hosts.iter().any(|h| h == host)
            && headers.get_all(header::HOST).iter().count() == 1
            && headers
                .get_all(header::ORIGIN)
                .iter()
                .all(|o| o.as_bytes() == format!("http://{host}").as_bytes())
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        let Some(token) = headers.get("x-raa-token") else {
            return false;
        };
        headers.get_all("x-raa-token").iter().count() == 1
            && token.as_bytes().len() == self.token.len()
            && Sha256::digest(token.as_bytes()) == Sha256::digest(self.token.as_bytes())
    }
}

pub(super) async fn serve(
    listener: TcpListener,
    spec: Spec,
    read_only: bool,
    shutdown: CancellationToken,
) -> Result<()> {
    let addr = listener.local_addr()?;
    ensure!(
        addr.ip().is_loopback(),
        "Dashboard requires a loopback listener"
    );
    let port = if addr.port() == 80 {
        String::new()
    } else {
        format!(":{}", addr.port())
    };
    let shutdown = shutdown.child_token();
    let _guard = shutdown.clone().drop_guard();
    let app = Arc::new(App {
        hosts: [format!("127.0.0.1{port}"), format!("localhost{port}")],
        token: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
        control: Controls::new(&spec, read_only),
        spec,
        shutdown: shutdown.clone(),
        reads: Arc::new(Semaphore::new(4)),
        invalidations: watch::channel(Value::Null).0,
    });
    let router = Router::new().fallback(handle).with_state(app.clone());
    let serve = async {
        let result = axum::serve(listener, router)
            .with_graceful_shutdown(shutdown.clone().cancelled_owned())
            .await;
        shutdown.cancel();
        result
    };
    let (result, ()) = tokio::join!(serve, poll(&app));
    app.control.drain().await?;
    result?;
    Ok(())
}

async fn poll(app: &Arc<App>) {
    let mut ticks = time::interval(Duration::from_millis(500));
    ticks.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _=app.shutdown.cancelled()=>break,
            _=ticks.tick()=> {
                if app.invalidations.receiver_count()==0 {continue;}
                match app.read(read_model::invalidation).await {
                    Ok(value)=> {app.invalidations.send_if_modified(|old|if *old==value {false} else {*old=value;true});}
                    Err(e)=>eprintln!("SSE poll failed: {e:#}"),
                }
            }
        }
    }
}

async fn events(app: Arc<App>) -> Result<Response> {
    let mut invalidations = app.invalidations.subscribe();
    let mut control = app.control.changes.subscribe();
    let mut current = app.read(read_model::invalidation).await?;
    let stream = async_stream::stream! {
        yield Ok::<_,Infallible>(Event::default().event("invalidation").data(current.to_string()));
        loop {
            tokio::select! {
                _=app.shutdown.cancelled()=>break,
                Ok(())=invalidations.changed()=> {
                    let value=invalidations.borrow_and_update().clone();
                    if value!=current {
                        current = value;
                        yield Ok(Event::default().event("invalidation").data(current.to_string()));
                    }
                }
                Ok(())=control.changed()=> {
                    let frame=control.borrow_and_update().to_string();
                    yield Ok(Event::default().event("control").data(frame));
                }
            }
        }
    };
    Ok((
        [(header::CACHE_CONTROL, "no-cache, no-transform")],
        Sse::new(stream).keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keepalive"),
        ),
    )
        .into_response())
}

fn asset(headers: &HeaderMap, bytes: &'static [u8], tag: &str, mime: &str) -> Response {
    let matched = headers.get(header::IF_NONE_MATCH).is_some_and(|v| v == tag);
    let status = if matched {
        StatusCode::NOT_MODIFIED
    } else {
        StatusCode::OK
    };
    let body = if matched {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    (
        status,
        [
            (header::ETAG, tag),
            (header::CACHE_CONTROL, "no-cache"),
            (header::CONTENT_TYPE, mime),
        ],
        body,
    )
        .into_response()
}

fn page(spec: &Spec, control: Value) -> Result<String> {
    let (snapshot, units) = projection::snapshot(spec)?;
    let mut ownership = Ownership::new(&snapshot["run"]);
    for u in units {
        ownership.add(&u.id, &u.sources, u.ranges.as_deref().unwrap_or_default());
    }
    let lore = ownership.read(spec, None, None).unwrap_or_else(|e| {
        eprintln!("Cannot read Lore overview: {e:#}");
        Value::Null
    });
    let title = snapshot["run"]["name"]
        .as_str()
        .unwrap_or(&spec.name)
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;");
    let encode = |v: &Value| v.to_string().replace('<', "\\u003c");
    Ok(format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RewriteAlmostAnything · {title}</title>
<style>{}</style></head>
<body><div id="app"><noscript>Enable JavaScript to view the RAA dashboard.</noscript></div>
<script type="application/json" id="snapshot">{}</script>
<script type="application/json" id="lore">{}</script>
<script type="application/json" id="control">{}</script>
<script src="/app.js"></script></body></html>"#,
        std::str::from_utf8(CSS)?,
        encode(&snapshot),
        encode(&lore),
        encode(&control)
    ))
}

fn error(status: StatusCode, message: impl ToString) -> Response {
    (status, Json(json!({"error":message.to_string()}))).into_response()
}
fn bad(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, message)
}
fn missing() -> Response {
    error(StatusCode::NOT_FOUND, "Not found")
}

async fn handle(State(app): State<Arc<App>>, request: Request) -> Response {
    let mut response = match dispatch(app, request).await {
        Ok(response) => response,
        Err(e)
            if matches!(
                e.downcast_ref::<lore::Error>(),
                Some(lore::Error::CommunityNotFound(_))
            ) =>
        {
            error(StatusCode::NOT_FOUND, e)
        }
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    response
        .headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(axum::http::HeaderValue::from_static("no-store"));
    response
}

async fn dispatch(app: Arc<App>, request: Request) -> Result<Response> {
    let (parts, body) = request.into_parts();
    if !app.allowed(&parts.headers) {
        return Ok(error(StatusCode::FORBIDDEN, "Forbidden origin or host"));
    }
    let path = parts.uri.path();
    if parts.method == Method::POST {
        if !app.authorized(&parts.headers) {
            return Ok(error(StatusCode::FORBIDDEN, "Invalid session token"));
        }
        if app.control.read_only {
            return Ok(error(
                StatusCode::NOT_IMPLEMENTED,
                "Dashboard is running in read-only mode",
            ));
        }
        let bytes = tokio::select! {
            _=app.shutdown.cancelled()=>return Ok(StatusCode::SERVICE_UNAVAILABLE.into_response()),
            body=to_bytes(body,256*1024)=>body,
        };
        let Ok(bytes) = bytes else {
            return Ok(error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body too large",
            ));
        };
        let input = if bytes.is_empty() {
            json!({})
        } else {
            let Ok(input) = serde_json::from_slice(&bytes) else {
                return Ok(bad("Invalid JSON body"));
            };
            input
        };
        return controls::post(&app, path, input).await;
    }
    if parts.method != Method::GET {
        return Ok((
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, POST")],
        )
            .into_response());
    }
    let Ok(Query(query)) = Query::<HashMap<String, String>>::try_from_uri(&parts.uri) else {
        return Ok(bad("Invalid query parameters"));
    };
    let value = match path {
        "/" => {
            let mut control = app.control.state();
            control["token"] = json!(app.token);
            return Ok(Html(app.read(move |s| page(s, control)).await?).into_response());
        }
        "/app.js" => {
            return Ok(asset(
                &parts.headers,
                JS,
                &JS_ETAG,
                "application/javascript; charset=utf-8",
            ));
        }
        "/app.css" => {
            return Ok(asset(
                &parts.headers,
                CSS,
                &CSS_ETAG,
                "text/css; charset=utf-8",
            ));
        }
        "/api/events" => return events(app).await,
        "/api/control" => app.control.state(),
        "/api/config" => controls::document(&app.spec)?,
        "/api/summary" => app.read(read_model::summary).await?,
        "/api/snapshot" => app.read(|s| Ok(projection::snapshot(s)?.0)).await?,
        "/api/units" | "/api/attempts" => {
            let parse = |name: &str, min| query.get(name).map(|s| number(s, min)).transpose();
            let (Ok(limit), Ok(offset)) = (parse("limit", 1), parse("offset", 0)) else {
                return Ok(bad("Invalid pagination parameters"));
            };
            let attempts = path == "/api/attempts";
            app.read(move |s| {
                read_model::page(
                    s,
                    attempts,
                    &query,
                    limit.unwrap_or(100).min(500),
                    offset.unwrap_or(0),
                )
            })
            .await?
        }
        "/api/lore" | "/api/lore/community" => {
            let detail = path.ends_with("/community");
            let key = if detail { "id" } else { "parent" };
            let id = query.get(key).cloned();
            if id.as_deref().is_some_and(|id| !valid_id(id)) || (detail && id.is_none()) {
                return Ok(bad("Invalid community id"));
            }
            app.read(move |s| {
                let state = read_model::ownership(s)?;
                if detail {
                    state.read(s, None, id.as_deref())
                } else {
                    state.read(s, id, None)
                }
            })
            .await?
        }
        _ if let Some(raw) = path.strip_prefix("/api/attempt/") => {
            let Ok(id) = number(raw, 1) else {
                return Ok(bad("Invalid attempt id"));
            };
            let Some(record) = app.read(move |s| read_model::attempt(s, id)).await? else {
                return Ok(error(StatusCode::NOT_FOUND, "Attempt not found"));
            };
            record
        }
        _ if let Some((task, kind)) = path
            .strip_prefix("/api/task/")
            .and_then(|p| p.rsplit_once('/')) =>
        {
            if !valid_id(task) {
                return Ok(bad("Invalid task id"));
            }
            let (action, input) = match kind {
                "code" => ("task/code", json!({"taskId":task})),
                "file" => {
                    let (Some(side), Some(path)) = (query.get("side"), query.get("path")) else {
                        return Ok(bad("Expected side and path query parameters"));
                    };
                    if !matches!(side.as_str(), "source" | "target") || !valid_path(path) {
                        return Ok(bad("Invalid side or path"));
                    }
                    ("task/file", json!({"taskId":task,"side":side,"path":path}))
                }
                _ => return Ok(missing()),
            };
            match controls::command(&app, action, input, app.shutdown.child_token()).await {
                Ok(v) => v,
                Err(e) => return Ok(error(StatusCode::NOT_FOUND, e)),
            }
        }
        _ => return Ok(missing()),
    };
    Ok(Json(value).into_response())
}

//! Simulator-only entry point. This static library is never linked into Kuma.
use axum::{
    body::Body,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use kuma_core::{library, Core};
use serde_json::{json, Value};
use std::{
    ffi::{c_char, CStr, CString},
    path::Path,
    sync::{Arc, OnceLock},
};
use tokio::{
    net::TcpListener,
    runtime::{Builder, Runtime},
    task::JoinHandle,
};

static RUNTIME: OnceLock<Runtime> = OnceLock::new();
static PROBE: OnceLock<Probe> = OnceLock::new();

struct Probe {
    core: Arc<Core>,
    base: String,
    server: JoinHandle<()>,
    root: Value,
    cached: String,
}

// Keep the fixture inside the simulator. Reuse the local gateway for correct
// Range responses, forwarding only the requested range, never a credential.
async fn site(core: Arc<Core>, source: String) -> (String, JoinHandle<()>) {
    let router = Router::new()
        .route("/api/health", get(|| async { "OK" }))
        .route(
            "/api/auth/me",
            post(|| async { Json(json!({"token":"fixture"})) }),
        )
        .route(
            "/api/works",
            get(|| async { Json(json!({"works":[{"id":42}]})) }),
        )
        .route(
            "/api/tracks/42",
            get(|| async {
                Json(json!([{"type":"audio", "title":"b.m4a", "hash":"42",
                         "mediaStreamUrl":"/api/media/b.m4a"}]))
            }),
        )
        .route(
            "/api/media/b.m4a",
            get(move |headers: HeaderMap| async move {
                if !headers
                    .get(header::AUTHORIZATION)
                    .is_some_and(|v| v == "Bearer fixture")
                {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                let mut request = core.http.get(&source);
                if let Some(range) = headers.get(header::RANGE) {
                    request = request.header(header::RANGE, range);
                }
                let incoming = request.send().await.unwrap();
                let mut result = Response::builder().status(incoming.status());
                *result.headers_mut().unwrap() = incoming.headers().clone();
                result
                    .header(header::CONNECTION, "close")
                    .body(Body::from_stream(incoming.bytes_stream()))
                    .unwrap()
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base, server)
}

async fn login(core: &Arc<Core>, base: &str, user: &str) -> Result<Value, String> {
    let connected = core
        .dispatch(
            "kikoeru:connect",
            json!({"serverUrl":base, "username":user, "password":"fixture"}),
        )
        .await?;
    Ok(connected["root"]["id"].clone())
}

impl Probe {
    async fn cached_status(&self) -> Result<u16, String> {
        self.core
            .http
            .get(&self.cached)
            .header("Range", "bytes=0-1")
            .send()
            .await
            .map(|r| r.status().as_u16())
            .map_err(|e| e.to_string())
    }

    async fn isolation(&self) -> Result<Value, String> {
        login(&self.core, &self.base, "other").await?;
        let switched = self.cached_status().await?;
        login(&self.core, &self.base, "listener").await?;
        if self.cached_status().await? != 206 {
            return Err("Original account did not recover its grant".into());
        }
        // There is no explicit logout IPC. Simulate removal of *only* this
        // throwaway test account and confirm the old capability stops working.
        self.core
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM kikoeru_accounts WHERE base=?1", [&self.base])
            .map_err(|e| e.to_string())?;
        let removed = self.cached_status().await?;
        login(&self.core, &self.base, "listener").await?;
        Ok(json!({"switched":switched, "removed":removed}))
    }
}

async fn dispatch(request: Value) -> Result<Value, String> {
    let action = request["action"].as_str().ok_or("Missing action")?;
    let payload = request["payload"].clone();
    if action == "open" {
        let core = Core::open(std::env::temp_dir().join("probe"))?;
        core.start_media().await?;
        let album = Path::new(payload["album"].as_str().ok_or("Missing fixtures")?)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        library::allow_scan(&core, &album)?;
        core.dispatch(
            "library:scan",
            json!({"rootPath":album, "workDirectoryDepth":0}),
        )
        .await?;
        let local = core.local_url(&album.join("a.wav"));
        let (base, server) = site(core.clone(), core.local_url(&album.join("b.m4a"))).await;
        let root = login(&core, &base, "listener").await?;
        let page = core
            .dispatch("kikoeru:listWorks", json!({"rootId":root}))
            .await?;
        let tracks = core
            .dispatch("kikoeru:getTracks", json!({"rootId":root, "workId":42}))
            .await?;
        let mut track = tracks["mediaFiles"][0].clone();
        track["workId"] = page["items"][0]["id"].clone();
        let url = core.dispatch("mediaCache:resolve", track.clone()).await?;
        let cached = url.as_str().ok_or("Missing media URL")?.to_owned();
        PROBE
            .set(Probe {
                core,
                base,
                server,
                root,
                cached,
            })
            .map_err(|_| "Already open")?;
        return Ok(json!({"tracks":[local,url],"nextTrack":track}));
    }
    let probe = PROBE.get().ok_or("Core not ready")?;
    let core = &probe.core;
    if action == "isolation" {
        return probe.isolation().await;
    }
    if action == "offline" {
        probe.server.abort();
        while !probe.server.is_finished() {
            tokio::task::yield_now().await;
        }
        let address = probe.base.trim_start_matches("http://");
        if tokio::net::TcpStream::connect(address).await.is_ok() {
            return Err("Fixture still reachable".into());
        }
        let stats = core.dispatch("mediaCache:stats", Value::Null).await?;
        return Ok(
            json!({"cachedBytes":stats["usedBytes"], "status":probe.cached_status().await?}),
        );
    }
    if action == "removeSource" {
        core.dispatch("library:clearRootIndex", json!({"rootId":probe.root}))
            .await?;
        return Ok(json!({"status":probe.cached_status().await?}));
    }
    core.dispatch(action, payload).await
}

// Swift supplies a NUL-terminated JSON string and releases exactly one result.
#[no_mangle]
unsafe extern "C" fn probe_call(input: *const c_char) -> *mut c_char {
    let runtime = RUNTIME.get_or_init(|| {
        Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
    });
    let request = serde_json::from_slice(CStr::from_ptr(input).to_bytes()).unwrap();
    let value = runtime
        .block_on(dispatch(request))
        .unwrap_or_else(|error| json!({"error":error}));
    CString::new(value.to_string()).unwrap().into_raw()
}

#[no_mangle]
unsafe extern "C" fn probe_release(output: *mut c_char) {
    drop(CString::from_raw(output));
}

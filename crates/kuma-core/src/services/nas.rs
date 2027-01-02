use super::{
    identifier, native, read_bytes, Profile, ReadError, Service, MAX_JSON, MAX_SAFE_INTEGER,
};
use crate::{kikoeru, Core};
use chrono::DateTime;
use regex::{Captures, Regex};
use serde_json::{json, Value};
use std::sync::Arc;
use std::{
    collections::{HashSet, VecDeque},
    sync::LazyLock,
    time::Duration,
};
use url::Url;

const INVALID: &str = "下载服务响应格式不兼容，请检查服务版本。";
const MANIFEST_LIMIT: &str = "文件清单最多支持 50000 个文件和目录。";
const MAX_ENTRIES: usize = 50_000;
const MAX_REQUEST: usize = 1024 * 1024;
const BUSY: &str = "无法读取自建库下载状态，请重新打开应用。";

#[derive(Default)]
pub(super) struct Downloads {
    pub(super) revision: u64,
    // A failed verification does not change the source of an ongoing lookup.
    committed: u64,
    previews: VecDeque<Manifest>,
}

impl Downloads {
    pub(super) fn did_save(&mut self) {
        self.committed += 1;
        self.previews.clear();
    }
}

struct Manifest {
    id: String,
    source: Value,
    paths: HashSet<String>,
}

pub(super) async fn dispatch(
    core: &Arc<Core>,
    action: &str,
    input: Value,
) -> Result<Value, String> {
    let service = Service::Nas;
    if action == "nativeTargets" {
        return native::targets(core, &input).await;
    }
    if action == "configure" {
        // Verify outside the lock. A later change or disconnect wins over slow probes.
        let revision = {
            let mut state = core.services.downloads.lock().map_err(|_| BUSY)?;
            state.revision += 1;
            state.revision
        };
        let mut profiles = core.blocking(move |core| service.read(core)).await?;
        let status = match input.get("mode").and_then(Value::as_str) {
            Some("default") => {
                // The work page will choose a native folder. Deselect the
                // independent service without forgetting its token or routes.
                profiles.active = None;
                profiles.native = None;
                None
            }
            Some("native") => {
                let target = native::configure(core, &input).await?;
                let status = native::status(target.watcher);
                profiles.native = Some(target);
                Some(status)
            }
            None | Some("independent") => {
                profiles.select(service, &input)?;
                match profiles.current() {
                    Some(next) => Some(verify(core, next).await?),
                    None => None,
                }
            }
            _ => return Err("未知的自建库下载方式。".into()),
        };
        let mut result = profiles.public(service);
        if let Some(status) = status {
            result["status"] = status;
        }
        return core
            .blocking(move |core| {
                let mut state = core.services.downloads.lock().map_err(|_| BUSY)?;
                if state.revision != revision {
                    return Err("下载服务配置已在其他操作中变更，请重新检查设置。".into());
                }
                profiles.save(service, core)?;
                state.did_save();
                Ok(result)
            })
            .await;
    }
    if action == "inventory" {
        let work = work_id(&input["workId"])?;
        let root = input
            .get("kikoeruRootId")
            .map(|v| v.as_u64().ok_or(INVALID))
            .transpose()?;
        if root.is_some() && input["includeDownloader"] != true {
            return super::inventory::lookup(core, &work, None, root).await;
        }
        // The downloader can answer before a slower catalog. Compare the
        // committed configuration even when the request started without one.
        let (profiles, revision) = core
            .blocking(move |core| {
                let state = core.services.downloads.lock().map_err(|_| BUSY)?;
                Ok((service.read(core)?, state.committed))
            })
            .await?;
        let result = match &profiles.native {
            // After switching servers, the work page asks about the new
            // library before a folder has been chosen there.
            Some(target)
                if input["followKikoeru"] == true
                    && root.is_some_and(|id| id != target.root_id) =>
            {
                super::inventory::lookup(core, &work, None, root).await?
            }
            Some(target) => native::inventory(core, target, &work, root).await?,
            None => super::inventory::lookup(core, &work, profiles.current(), root).await?,
        };
        if core.services.downloads.lock().map_err(|_| BUSY)?.committed != revision {
            return Err("下载服务配置已变更，请重新检查库存。".into());
        }
        return Ok(result);
    }
    let profiles = core.blocking(move |core| service.read(core)).await?;
    if action == "config" {
        if input["resume"] == true {
            if let Some(target) = profiles.native.as_ref().filter(|target| {
                input
                    .get("kikoeruRootId")
                    .is_none_or(|id| id == target.root_id)
            }) {
                native::resume(core, target);
            }
        }
        return Ok(profiles.public(service));
    }
    if matches!(action, "preview" | "enqueue") {
        let source = normalize_source(&input)?;
        if action == "preview" {
            let mut preview = match &profiles.native {
                Some(target) => native::preview(core, target, &source).await?,
                None => {
                    let p = profiles.current().ok_or("请先配置下载服务。")?;
                    request(core, p, "/api/preview", Some(&source)).await?
                }
            };
            return core
                .blocking(move |core| {
                    let manifest = validate_preview(&mut preview, source)?;
                    let mut state = core.services.downloads.lock().map_err(|_| BUSY)?;
                    if service.read(core)? != profiles {
                        return Err("下载服务已变更，请重新预览。".into());
                    }
                    state.previews.retain(|m| m.id != manifest.id);
                    if state.previews.len() >= 32 {
                        state.previews.pop_front();
                    }
                    state.previews.push_back(manifest);
                    Ok(preview)
                })
                .await;
        }
        let (body, profiles) = core
            .blocking(move |core| {
                let state = core.services.downloads.lock().map_err(|_| BUSY)?;
                if service.read(core)? != profiles {
                    return Err("下载服务已变更，请重新预览。".into());
                }
                Ok((selection(&state, &input, source)?, profiles))
            })
            .await?;
        if let Some(target) = &profiles.native {
            return native::submit(core, target, &body).await;
        }
        let p = profiles.current().ok_or("请先配置下载服务。")?;
        let mut job = request(core, p, "/api/jobs", Some(&body)).await?;
        validate_job(&mut job, &p.token)?;
        return Ok(job);
    }
    if let Some(target) = &profiles.native {
        return native::dispatch(core, target, action, &input).await;
    }
    let p = profiles.current().ok_or("请先配置下载服务。")?;
    match action {
        "status" => status(core, p).await,
        "jobs" => {
            let mut jobs = request(core, p, "/api/jobs", None).await?;
            let items = jobs
                .as_array_mut()
                .filter(|a| a.len() <= 10_000)
                .ok_or(INVALID)?;
            for item in items {
                validate_job(item, &p.token)?;
            }
            Ok(jobs)
        }
        "pause" | "retry" => {
            let id = input["jobId"]
                .as_str()
                .filter(|s| identifier(s, 1, 128))
                .ok_or("自建库下载任务编号无效。")?;
            let path = format!("/api/jobs/{id}/{action}");
            let mut job = request(core, p, &path, Some(&json!({}))).await?;
            validate_job(&mut job, &p.token)?;
            Ok(job)
        }
        _ => Err("未知的自建库下载请求。".into()),
    }
}

pub(crate) fn work_id(v: &Value) -> Result<String, String> {
    let invalid = "请输入有效的 RJ 作品编号。";
    let raw = v.as_str().ok_or(invalid)?.trim();
    let digits = raw
        .get(2..)
        .filter(|s| (1..=8).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit()))
        .ok_or(invalid)?;
    if !raw[..2].eq_ignore_ascii_case("RJ") {
        return Err(invalid.into());
    }
    let n = digits
        .parse::<u32>()
        .ok()
        .filter(|n| *n != 0)
        .ok_or(invalid)?;
    Ok(if n < 1_000_000 {
        format!("RJ{n:06}")
    } else {
        format!("RJ{n:08}")
    })
}

fn normalize_source(input: &Value) -> Result<Value, String> {
    let work_id = work_id(&input["workId"])?;
    let invalid = "下载来源必须是已知的 ASMR.ONE API 地址。";
    let raw = input["sourceUrl"].as_str().ok_or(invalid)?;
    let url = Url::parse(raw).map_err(|_| invalid)?;
    if !matches!(url.path(), "/" | "/works" | "/works/")
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid.into());
    }
    let source = kikoeru::normalize(raw).map_err(|_| invalid)?;
    if !kikoeru::is_asmr(&source) {
        return Err(invalid.into());
    }
    Ok(json!({"workId": work_id, "sourceUrl": source}))
}

fn valid_path(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.encode_utf16().count() <= 4096
            && !s.chars().any(|c| c == '\\' || c.is_ascii_control())
            && s.split('/').all(|part| !matches!(part, "" | "." | ".."))
    })
}

fn selection(state: &Downloads, input: &Value, mut source: Value) -> Result<Value, String> {
    let (id, selected) = match (input.get("manifestId"), input.get("selectedPaths")) {
        (None, None) => return Ok(source),
        (Some(id), Some(paths)) => (id, paths),
        _ => return Err("文件选择必须同时包含预览编号与所选路径，请重新预览。".into()),
    };
    let invalid = "文件选择无效，请重新选择文件或目录。";
    let id = id
        .as_str()
        .filter(|s| identifier(s, 1, 128))
        .ok_or(invalid)?;
    let paths = selected
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or(invalid)?;
    if paths.len() > MAX_ENTRIES {
        return Err("最多选择 50000 个文件或目录，请改选父目录或减少所选项。".into());
    }
    let known = state
        .previews
        .iter()
        .find(|m| m.id == id && m.source == source)
        .ok_or("文件预览已失效，请重新预览后下载。")?;
    let mut seen = HashSet::new();
    for path in paths {
        let path = path
            .as_str()
            .filter(|s| valid_path(path) && seen.insert(*s))
            .ok_or(invalid)?;
        if !known.paths.contains(path) {
            return Err("所选路径不在文件预览中，请重新预览。".into());
        }
    }
    source["manifestId"] = json!(id);
    source["selectedPaths"] = selected.clone();
    Ok(source)
}

fn validate_preview(value: &mut Value, source: Value) -> Result<Manifest, String> {
    let inconsistent = "文件预览响应不一致，请刷新预览。";
    fields(
        value,
        &[
            "workId",
            "title",
            "sourceUrl",
            "manifestId",
            "entries",
            "totalFiles",
            "totalBytes",
            "unknownSizeFiles",
        ],
    )?;
    let id = value["manifestId"]
        .as_str()
        .filter(|s| identifier(s, 1, 128))
        .ok_or(INVALID)?
        .to_owned();
    if !short(&value["title"])
        || !["totalFiles", "totalBytes", "unknownSizeFiles"]
            .iter()
            .all(|k| integer(&value[k]))
    {
        return Err(INVALID.into());
    }
    if work_id(&value["workId"])? != source["workId"] || value["sourceUrl"] != source["sourceUrl"] {
        return Err(inconsistent.into());
    }
    let entries = value["entries"].as_array_mut().ok_or(INVALID)?;
    if entries.len() > MAX_ENTRIES {
        return Err(MANIFEST_LIMIT.into());
    }
    let mut paths = HashSet::with_capacity(entries.len());
    let mut files = 0;
    for entry in entries {
        fields(entry, &["path", "type", "size"])?;
        if !valid_path(&entry["path"]) || (!entry["size"].is_null() && !integer(&entry["size"])) {
            return Err(INVALID.into());
        }
        match entry["type"].as_str() {
            Some("file") => files += 1,
            Some("directory") => (),
            _ => return Err(INVALID.into()),
        }
        if !paths.insert(entry["path"].as_str().unwrap().to_owned()) {
            return Err(inconsistent.into());
        }
    }
    if value["totalFiles"] != files {
        return Err(inconsistent.into());
    }
    value["workId"] = source["workId"].clone();
    Ok(Manifest { id, source, paths })
}

fn fields(value: &mut Value, keys: &[&str]) -> Result<(), String> {
    let obj = value.as_object_mut().ok_or(INVALID)?;
    obj.retain(|k, _| keys.contains(&k.as_str()));
    if obj.len() != keys.len() {
        return Err(INVALID.into());
    }
    Ok(())
}

fn integer(value: &Value) -> bool {
    value.as_u64().is_some_and(|n| n <= MAX_SAFE_INTEGER)
}

fn short(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.encode_utf16().count() <= 4096)
}

fn diagnostic(value: &mut Value, token: &str) -> Result<(), String> {
    if !value.is_null() {
        if !short(value) {
            return Err(INVALID.into());
        }
        static BEARER: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"(?i)Bearer\s+[^\s"'<>]+"#).unwrap());
        static ADDRESS: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"(?i)(?:https?|socks5h?)://[^\s"'<>]+"#).unwrap());
        let text = value.as_str().ok_or(INVALID)?;
        // A third-party service may accept a one-character credential. Replacing
        // every occurrence can corrupt URLs before the address scrubber sees them.
        if token.chars().count() < 4 && text.contains(token) {
            *value = json!("[已隐藏]");
            return Ok(());
        }
        let text = text.replace(token, "[已隐藏]");
        let text = BEARER.replace_all(&text, "Bearer [已隐藏]");
        let text = ADDRESS.replace_all(&text, |caps: &Captures<'_>| {
            let Ok(mut url) = Url::parse(&caps[0]) else {
                return "[地址已隐藏]".to_string();
            };
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        });
        *value = json!(text);
    }
    Ok(())
}

#[test]
fn short_tokens_hide_affected_diagnostics_without_mangling_links() {
    let mut message = json!("https://user:secret@server.test/?key=private");
    diagnostic(&mut message, "s").unwrap();
    assert_eq!(message, "[已隐藏]");
    let mut safe = json!("暂时离线");
    diagnostic(&mut safe, "s").unwrap();
    assert_eq!(safe, "暂时离线");
    diagnostic(&mut safe, "").unwrap();
    assert_eq!(safe, "[已隐藏]");
}

fn validate_job(job: &mut Value, token: &str) -> Result<(), String> {
    let retry_delay = job.get("retryInSeconds").cloned();
    let counts = ["succeededFiles", "failedFiles"].map(|key| (key, job.get(key).cloned()));
    fields(
        job,
        &[
            "id",
            "workId",
            "title",
            "sourceUrl",
            "state",
            "totalFiles",
            "completedFiles",
            "totalBytes",
            "downloadedBytes",
            "currentFile",
            "error",
            "destination",
            "createdAt",
            "updatedAt",
        ],
    )?;
    if !job["id"].as_str().is_some_and(|s| identifier(s, 1, 128))
        || !job["workId"]
            .as_str()
            .is_some_and(|s| (1..=32).contains(&s.len()))
        || !short(&job["title"])
        || !job["sourceUrl"].as_str().is_some_and(|s| s.len() <= 2048)
        || !matches!(
            job["state"].as_str(),
            Some(
                "queued"
                    | "preparing"
                    | "downloading"
                    | "verifying"
                    | "paused"
                    | "failed"
                    | "scan_pending"
                    | "completed"
                    | "exists"
            )
        )
        || ![
            "totalFiles",
            "completedFiles",
            "totalBytes",
            "downloadedBytes",
        ]
        .iter()
        .all(|k| integer(&job[k]))
        || !["currentFile", "destination"]
            .iter()
            .all(|k| job[k].is_null() || short(&job[k]))
        || !["createdAt", "updatedAt"].iter().all(|k| {
            job[k]
                .as_str()
                .is_some_and(|s| DateTime::parse_from_rfc3339(s).is_ok())
        })
    {
        return Err(INVALID.into());
    }
    if let Some(delay) = retry_delay {
        if !delay.is_null() && !integer(&delay) {
            return Err(INVALID.into());
        }
        job["retryInSeconds"] = delay;
    }
    let mut remaining = job["totalFiles"].as_u64().ok_or(INVALID)?;
    for (key, count) in counts {
        if let Some(count) = count {
            let count = count.as_u64().filter(|n| *n <= remaining).ok_or(INVALID)?;
            remaining -= count;
            job[key] = json!(count);
        }
    }
    diagnostic(&mut job["error"], token)
}

pub(super) async fn status(core: &Arc<Core>, p: &Profile) -> Result<Value, String> {
    validate_status(request(core, p, "/api/status", None).await?, p)
}

pub(super) async fn verify(core: &Core, p: &Profile) -> Result<Value, String> {
    validate_status(
        request_once(core, p, "/api/status", None)
            .await
            .map_err(|e| e.message)?,
        p,
    )
}

fn validate_status(mut data: Value, p: &Profile) -> Result<Value, String> {
    let flags = [
        "proxyConfigured",
        "proxyOnline",
        "sourceOnline",
        "kikoeruOnline",
        "libraryWritable",
    ];
    fields(
        &mut data,
        &[
            "version",
            "proxyConfigured",
            "proxyOnline",
            "sourceOnline",
            "kikoeruOnline",
            "libraryWritable",
            "freeBytes",
            "message",
        ],
    )?;
    if !data["version"]
        .as_str()
        .is_some_and(|s| (1..=128).contains(&s.len()))
        || !integer(&data["freeBytes"])
        || !flags.iter().all(|k| data[k].is_boolean())
    {
        return Err(INVALID.into());
    }
    diagnostic(&mut data["message"], &p.token)?;
    Ok(data)
}

pub(super) async fn inventory(core: &Arc<Core>, p: &Profile, id: &str) -> Result<Value, String> {
    let mut result = request(core, p, "/api/inventory", Some(&json!({"workId":id}))).await?;
    // Older services report only whether a matching directory was found.
    let media = result.get("mediaStatus").cloned();
    fields(
        &mut result,
        &[
            "workId",
            "state",
            "inLibrary",
            "indexed",
            "destination",
            "job",
            "message",
        ],
    )?;
    if !matches!(
        result["state"].as_str(),
        Some("exists" | "missing" | "unknown")
    ) || !["inLibrary", "indexed"]
        .iter()
        .all(|k| result[k].is_boolean() || result[k].is_null())
        || (!result["destination"].is_null() && !short(&result["destination"]))
    {
        return Err(INVALID.into());
    }
    if !result["job"].is_null() {
        validate_job(&mut result["job"], &p.token)?;
    }
    if let Some(status) = media {
        match status.as_str() {
            Some("present") if result["inLibrary"] == true && result["state"] == "exists" => {}
            Some("placeholder" | "link" | "unreadable")
                if result["inLibrary"].is_null() && result["state"] != "missing" => {}
            _ => return Err(INVALID.into()),
        }
        result["mediaStatus"] = status;
    }
    if work_id(&result["workId"])? != id
        || (!result["job"].is_null() && work_id(&result["job"]["workId"])? != id)
        || (result["state"] == "missing"
            && (result["inLibrary"] != false
                || result["indexed"] != false
                || !result["destination"].is_null()))
        || (result["state"] == "exists" && result["inLibrary"] != true && result["indexed"] != true)
    {
        return Err("自建库仓检响应不一致，请升级下载服务后重试。".into());
    }
    diagnostic(&mut result["message"], &p.token)?;
    result["workId"] = json!(id);
    Ok(result)
}

struct Failure {
    message: String,
    transient: bool,
}

impl From<&str> for Failure {
    fn from(s: &str) -> Self {
        Self {
            message: s.into(),
            transient: false,
        }
    }
}

fn network_error(error: reqwest::Error, p: &Profile, path: &str, read: bool) -> Failure {
    use std::{error::Error, io::ErrorKind};
    let mut cause = error.source();
    let mut kind = None;
    while let Some(e) = cause {
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            kind = Some(io.kind());
        }
        cause = e.source();
    }
    let private = Url::parse(&p.url).is_ok_and(|url| Service::Nas.private_host(&url));
    if path == "/api/inventory" {
        let message = match kind {
            _ if error.is_timeout() => "自建库检查超时，请稍后重试。",
            Some(ErrorKind::ConnectionRefused) => {
                "下载服务拒绝连接，请确认服务正在运行并检查端口。"
            }
            Some(ErrorKind::HostUnreachable | ErrorKind::PermissionDenied)
                if cfg!(target_os = "macos") && private =>
            {
                "无法访问下载服务，请检查局域网连接和系统设置中 Kuma Player 的“本地网络”权限。"
            }
            _ => "连接下载服务失败，请检查网络和服务状态后重试。",
        };
        return Failure {
            message: message.into(),
            transient: error.is_timeout()
                || error.is_body()
                || matches!(
                    kind,
                    Some(
                        ErrorKind::ConnectionRefused
                            | ErrorKind::ConnectionReset
                            | ErrorKind::BrokenPipe
                            | ErrorKind::TimedOut
                            | ErrorKind::NetworkUnreachable
                            | ErrorKind::HostUnreachable
                            | ErrorKind::UnexpectedEof
                    )
                ),
        };
    }
    if path == "/api/jobs" && read {
        if kind == Some(ErrorKind::ConnectionRefused) {
            return "下载服务拒绝连接，请检查服务状态和端口。".into();
        }
        if private {
            return "无法访问下载服务的私网地址，请连接对应的局域网或 VPN，或切换下载服务。".into();
        }
        if error.is_timeout() {
            return "读取任务超时，请检查下载服务和网络。".into();
        }
    }
    if error.is_timeout() {
        return "下载服务请求超时，请检查连接。提交任务后可刷新列表确认结果。".into();
    }
    "无法连接下载服务，请检查地址、证书和网络。".into()
}

async fn request(
    core: &Arc<Core>,
    p: &Profile,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    let inventory = path == "/api/inventory";
    let plan = Service::Nas.plan(core, p).await?;
    let changed = || async {
        let profiles = core.blocking(|core| Service::Nas.read(core)).await?;
        Ok::<_, String>(profiles.current() != Some(p))
    };
    for attempt in 0..=1 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
        if inventory && changed().await? {
            return Err("下载服务配置已变更，请重新检查库存。".into());
        }
        let result = plan
            .run(
                core,
                body.is_none() || inventory,
                |base| async move {
                    let endpoint = Profile {
                        url: base.to_owned(),
                        ..p.clone()
                    };
                    request_once(core, &endpoint, path, body).await
                },
                |r| r.as_ref().is_err_and(|e| e.transient),
            )
            .await;
        if inventory && changed().await? {
            return Err("下载服务配置已变更，请重新检查库存。".into());
        }
        match result {
            // Only this read-only POST may be replayed. A dropped job write is ambiguous.
            Err(e) if inventory && attempt == 0 && e.transient => continue,
            Err(e) => return Err(e.message),
            Ok(v) => return Ok(v),
        }
    }
    unreachable!()
}

async fn request_once(
    core: &Core,
    p: &Profile,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, Failure> {
    let url = format!("{}{path}", p.url);
    let timeout = match path {
        "/api/preview" => 60,
        "/api/jobs" if body.is_none() => 8,
        _ => 15,
    };
    let req = if let Some(data) = body {
        let bytes = serde_json::to_vec(data).map_err(|_| INVALID)?;
        if bytes.len() > MAX_REQUEST {
            return Err("下载请求超过 1 MiB，请改选父目录或减少所选项。".into());
        }
        core.http
            .post(url)
            .header("Content-Type", "application/json")
            .body(bytes)
    } else {
        core.http.get(url)
    };
    let fail = |e| {
        let mut error = network_error(e, p, path, body.is_none());
        if path != "/api/inventory" {
            error.transient = true;
        }
        error
    };
    let response = req
        .header("Accept", "application/json")
        .bearer_auth(&p.token)
        .timeout(Duration::from_secs(timeout))
        .send()
        .await
        .map_err(fail)?;
    let status = response.status();
    if status.is_redirection() {
        return Err("下载服务返回了重定向，请填写最终服务地址。".into());
    }
    if !status.is_success() {
        let code = status.as_u16();
        if code == 400 && matches!(path, "/api/preview" | "/api/jobs") {
            if let Ok(bytes) = read_bytes(response, MAX_JSON).await {
                if serde_json::from_slice::<Value>(&bytes)
                    .is_ok_and(|v| v["code"] == "manifest_limit")
                {
                    return Err(MANIFEST_LIMIT.into());
                }
            }
        } else if path == "/api/inventory"
            && matches!(code, 408 | 502 | 503 | 504)
            && !response.headers().contains_key("Retry-After")
        {
            return Err(Failure {
                message: format!("自建库检查暂时不可用（HTTP {code}），请稍后重试。"),
                transient: true,
            });
        }
        let message = match code {
            401 | 403 => "下载服务 API 令牌无效或权限不足，请检查配置。".into(),
            404 | 405 | 501 if matches!(path, "/api/preview" | "/api/inventory") => {
                "当前下载服务不支持仓检或文件预览，请升级后重试。不会自动下载整部作品。".into()
            }
            409 => "已有任务或下载范围发生冲突，请刷新任务并确认已有范围后重试。".into(),
            _ => format!("下载服务请求失败（HTTP {code}）。"),
        };
        return Err(Failure {
            message,
            transient: path != "/api/inventory" && matches!(code, 408 | 429 | 500..=599),
        });
    }
    let data = read_bytes(response, MAX_JSON).await.map_err(|e| match e {
        ReadError::Limit => Failure::from("下载服务响应过大，超过 8 MiB 限制。"),
        ReadError::Network(e) => fail(e),
    })?;
    serde_json::from_slice(&data)
        .map_err(|_| Failure::from("下载服务未返回有效 JSON，请检查服务地址。"))
}

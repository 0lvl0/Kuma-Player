use super::{read_bytes, tags, Profile, Profiles, Service, MAX_JSON, MAX_SAFE_INTEGER};
use crate::{Core, UnsealError};
use chrono::{DateTime, SecondsFormat};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;
use std::{collections::HashSet, sync::LazyLock, time::Duration};

pub(super) mod local;
mod pages;
pub(super) use pages::Catalog;

const INVALID: &str = "音声漫画服务数据格式不兼容，请刷新后重试。";
const OVERSIZED: &str = "音声漫画服务单次返回的数据超过 8 MiB，无法读取。";
const UNAVAILABLE: &str = "音声漫画服务暂时无法读取，请稍后重试。";
const OFFLINE: &str = "无法连接音声漫画服务，请检查网络和配置。";
const SCAN_CLOSED: &str = "当前音声漫画服务没有开放扫描。";
const CHANGED: &str = "漫画来源已变更，请刷新资料库后重试。";
const DISABLED: &str = "音声漫画功能已关闭。";
const STORAGE: &str = "暂时无法读写漫画连接设置，请稍后重试。";
const RELOAD: &str = "漫画连接设置已变化，请重新读取后再试。";
const LOCKED: &str = "系统安全存储不可用，请解锁钥匙串或凭据管理器后重试。";
const UNREADABLE: &str = "VOICE_COMIC_PROFILE_UNREADABLE";

static WORK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^voice-comic:(?:(?:RJ|BJ|VJ)[0-9]{6,9}|local-[a-f0-9]{64})$").unwrap()
});
static FILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^voice-comic-file[-:][a-f0-9]{64}$").unwrap());
static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{24}$").unwrap());
static EMPTY_SCAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{32}$").unwrap());
pub(super) static CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:RJ|BJ|VJ)[0-9]{6,9}$").unwrap());

pub(super) fn enabled(core: &Core) -> Result<(), String> {
    if core.setting("voiceComic.enabled") == true {
        Ok(())
    } else {
        Err(DISABLED.into())
    }
}

pub(super) fn session(core: &Core) -> Result<Profile, String> {
    enabled(core)?;
    Service::Comic
        .read(core)?
        .current()
        .cloned()
        .ok_or_else(|| "尚未配置音声漫画资料库。".into())
}

fn current(core: &Core, p: &Profile) -> Result<(), String> {
    if session(core)? != *p {
        return Err(CHANGED.into());
    }
    Ok(())
}

fn recent_works(core: &Core) -> Result<Value, String> {
    enabled(core)?;
    let mut works = super::history::local_recent(core)?;
    let profiles = match connection_profiles(core) {
        Ok(profiles) => profiles,
        Err(_) if !works.is_empty() => return Ok(Value::Array(works)),
        Err(error) => return Err(error),
    };
    if let Some(p) = profiles.current() {
        let mut remote = {
            let catalog = core.services.catalog.lock().map_err(|_| CHANGED)?;
            current(core, p)?;
            super::history::recent(core, p, &catalog)?
        };
        let scope = p.scope();
        remote.retain_mut(|work| attach_resources(core, p, &scope, work).is_ok());
        current(core, p)?;
        works.extend(remote);
        works.sort_by(|a, b| b["lastPlayedAt"].as_str().cmp(&a["lastPlayedAt"].as_str()));
    }
    enabled(core)?;
    Ok(Value::Array(works))
}

pub(super) async fn dispatch(
    core: &Arc<Core>,
    action: &str,
    payload: Value,
) -> Result<Value, String> {
    // Local folders never require a NAS session or an unlocked NAS credential.
    if matches!(
        action,
        "localRoots" | "localList" | "localRescan" | "localRemove" | "localEnrich"
    ) {
        core.blocking(enabled).await?;
        if action == "localEnrich" {
            if core.setting("voiceComic.localOnlineMetadata") == false {
                return Ok(json!({"updated":0,"more":false}));
            }
            return local::enrich::refresh(core).await;
        }
        return local::dispatch(core, action, payload).await;
    }
    if action == "rememberWork"
        && payload["workId"]
            .as_str()
            .is_some_and(|id| id.starts_with("voice-comic:local:"))
    {
        return core
            .blocking(move |core| {
                enabled(core)?;
                super::history::local_remember(core, &payload)
            })
            .await;
    }
    if action == "recentWorks" {
        return core.blocking(recent_works).await;
    }
    if action == "getConnection"
        && payload["firstSetup"] == true
        && core.blocking(enabled).await.is_err()
    {
        // A deliberate first-run action may check for an existing profile. Do not
        // expose saved addresses or enable any catalog, history or media access.
        let configured = core
            .blocking(|core| Ok(Service::Comic.read(core)?.current().is_some()))
            .await?;
        return Ok(json!({"configured":configured, "needsSetup":!configured, "serviceUrl":""}));
    }
    if action == "setup" {
        return Ok(match setup(core, &payload).await {
            Ok(public) => json!({"connection":public}),
            Err(message) => json!({"error":message}),
        });
    }
    if action == "dlsiteTags" {
        return Ok(if core.blocking(enabled).await.is_ok() {
            tags::get(core, &payload).await
        } else {
            json!([])
        });
    }
    let reading_connection =
        matches!(action, "getConfig" | "getConnection") && payload["firstSetup"] != true;
    let profiles = core
        .blocking(move |core| {
            enabled(core)?;
            if reading_connection {
                connection_profiles(core)
            } else {
                Service::Comic.read(core)
            }
        })
        .await?;
    let active = profiles.current();
    match action {
        "getConfig" => {
            return Ok(
                json!({"configured":active.is_some(), "hasToken":active.is_some(),
            "serviceUrl":profiles.active.as_deref().unwrap_or(""), "sourceId":active.map(|p| &p.id)}),
            )
        }
        "getConnection" => return Ok(profiles.public(Service::Comic)),
        _ => (),
    }
    let p = active.ok_or("尚未配置音声漫画资料库。")?;
    match action {
        "listWorks" => pages::list(core, p, payload).await,
        "rememberWork" => {
            let p = p.clone();
            core.blocking(move |core| {
                let catalog = core.services.catalog.lock().map_err(|_| CHANGED)?;
                current(core, &p)?;
                super::history::remember(core, &p, &payload, &catalog)
            })
            .await
        }
        "getScanStatus" => match request(core, p, "/api/admin/scan/status", true).await {
            Err(e) if e == SCAN_CLOSED => Ok(Value::Null),
            Ok(v) => scan_status(&v),
            Err(e) => Err(e),
        },
        "startScan" => {
            let confirmation = match payload.get("confirmEmpty") {
                None => None,
                Some(value) => Some(
                    value
                        .as_str()
                        .filter(|id| EMPTY_SCAN.is_match(id))
                        .ok_or(INVALID)?,
                ),
            };
            let data =
                request_with_confirmation(core, p, "/api/admin/scan", true, confirmation).await?;
            let accepted = data["accepted"].as_bool().ok_or(INVALID)?;
            Ok(json!({"accepted":accepted,"status":scan_status(&data["status"])?}))
        }
        _ => Err("未知的音声漫画请求。".into()),
    }
}

fn stored_record(db: &Connection) -> Result<Option<Vec<u8>>, String> {
    db.query_row(
        "SELECT value FROM vault WHERE name=?1 AND EXISTS (
            SELECT 1 FROM preferences WHERE name='voiceComic.enabled' AND value='true')",
        [Service::Comic.key()],
        |row| row.get(0),
    )
    .optional()
    .map_err(|_| STORAGE.into())
}

// Only corrupt ciphertext or an invalid decoded profile can authorize recovery.
// Neither a storage failure nor a locked keychain is evidence of corruption.
fn decode_record(core: &Core, bytes: &[u8]) -> Result<Option<Profiles>, String> {
    match core.try_unseal(Service::Comic.key(), bytes) {
        Ok(saved) => Ok(Service::Comic.parse_profiles(&saved).ok()),
        Err(UnsealError::Invalid(_)) => Ok(None),
        Err(UnsealError::Unavailable(_)) => Err(LOCKED.into()),
    }
}

fn connection_profiles(core: &Core) -> Result<Profiles, String> {
    let saved = {
        let store = core.store.lock().map_err(|_| STORAGE)?;
        stored_record(&store)?
    };
    let Some(bytes) = saved else {
        return Ok(Profiles::default());
    };
    if let Some(profiles) = decode_record(core, &bytes)? {
        return Ok(profiles);
    }
    check_recovery_key(core)?;
    Err(UNREADABLE.into())
}

fn check_recovery_key(core: &Core) -> Result<(), String> {
    // A truncated record can fail before unsealing even touches the system vault.
    core.cipher().map_err(|_| LOCKED)?;
    if !core.vault_key_is_current() {
        return Err(LOCKED.into());
    }
    Ok(())
}

fn unreadable_record(core: &Core, db: &Connection) -> Result<Vec<u8>, String> {
    let bytes = stored_record(db)?.ok_or(RELOAD)?;
    if decode_record(core, &bytes)?.is_some() {
        return Err(RELOAD.into());
    }
    Ok(bytes)
}

fn save_recovered(core: &Core, previous: &[u8], profiles: &Profiles) -> Result<(), String> {
    check_recovery_key(core)?;
    let key = Service::Comic.key();
    let sealed = core
        .seal(key, &serde_json::to_string(profiles).map_err(|_| STORAGE)?)
        .map_err(|_| STORAGE)?;
    let mut store = core.store.lock().map_err(|_| STORAGE)?;
    let tx = store.transaction().map_err(|_| STORAGE)?;
    if unreadable_record(core, &tx)? != previous {
        return Err(RELOAD.into());
    }
    // Preserve the exact ciphertext. To restore it, put it back under its
    // original name, which is also the authenticated context of the record.
    let backup = format!("{key}.backup.{}", uuid::Uuid::new_v4());
    let archived = tx
        .execute(
            "INSERT INTO vault(name,value) VALUES(?1,?2)",
            params![backup, previous],
        )
        .map_err(|_| STORAGE)?;
    let updated = tx
        .execute(
            "UPDATE vault SET value=?1 WHERE name=?2 AND value=?3",
            params![sealed, key, previous],
        )
        .map_err(|_| STORAGE)?;
    if archived != 1 || updated != 1 {
        return Err(STORAGE.into());
    }
    tx.commit().map_err(|_| STORAGE)?;
    drop(store);
    core.services.invalidate_media(key);
    Ok(())
}

async fn setup(core: &Arc<Core>, payload: &Value) -> Result<Value, String> {
    let _setup = core
        .services
        .setup
        .try_lock()
        .map_err(|_| "正在验证音声漫画服务，请稍候。")?;
    let first = payload["firstSetup"] == true;
    let recover = payload["recoverUnreadable"] == true;
    let (initial, mut profiles, previous) = core
        .blocking(move |core| {
            let initial = core.setting("voiceComic.enabled");
            if recover {
                if first || initial != true {
                    return Err(DISABLED.into());
                }
                check_recovery_key(core)?;
                let store = core.store.lock().map_err(|_| STORAGE)?;
                let previous = unreadable_record(core, &store)?;
                // No prior token, route, source ID or history may be inherited.
                return Ok((initial, Profiles::default(), Some(previous)));
            }
            let first_setup = first && initial != true;
            if !first_setup {
                enabled(core)?;
            }
            let profiles = Service::Comic.read(core)?;
            if first_setup && !profiles.entries.is_empty() {
                return Err("已有漫画连接，请先开启音声漫画。".into());
            }
            Ok((initial, profiles, None))
        })
        .await?;
    profiles.select(Service::Comic, payload)?;
    let p = profiles.current().ok_or(INVALID)?;
    verify(core, p, false).await?;
    core.blocking(move |core| {
        let mut catalog = core.services.catalog.lock().map_err(|_| CHANGED)?;
        if core.setting("voiceComic.enabled") != initial {
            return Err(CHANGED.into());
        }
        if let Some(previous) = previous {
            save_recovered(core, &previous, &profiles)?;
        } else {
            profiles.save(Service::Comic, core)?;
        }
        catalog.clear();
        Ok(profiles.public(Service::Comic))
    })
    .await
}

pub(super) async fn verify(
    core: &Arc<Core>,
    p: &Profile,
    active: bool,
) -> Result<Option<u64>, String> {
    let summary = request(core, p, "/api/library/summary", active).await?;
    if !matches!(
        summary["libraryKind"].as_str(),
        Some("voice-comic" | "voice-comic-test")
    ) {
        return Err("连接的服务不是音声漫画资料库。".into());
    }
    Ok(summary["workCount"]
        .as_u64()
        .filter(|n| *n <= MAX_SAFE_INTEGER))
}

async fn request(core: &Arc<Core>, p: &Profile, path: &str, active: bool) -> Result<Value, String> {
    request_with_confirmation(core, p, path, active, None).await
}

async fn request_with_confirmation(
    core: &Arc<Core>,
    p: &Profile,
    path: &str,
    active: bool,
    confirmation: Option<&str>,
) -> Result<Value, String> {
    let check = || {
        let profile = p.clone();
        core.blocking(move |core| current(core, &profile))
    };
    if !active {
        if path != "/api/library/summary" {
            return Err(DISABLED.into());
        }
        return request_at(core, p, &p.url, path, false, None).await;
    }
    let plan = Service::Comic.plan(core, p).await?;
    plan.run(
        core,
        path != "/api/admin/scan",
        |base| async move {
            check().await?;
            request_at(core, p, base, path, true, confirmation).await
        },
        |r| r.as_ref().is_err_and(|e| e == OFFLINE),
    )
    .await
}

async fn request_at(
    core: &Arc<Core>,
    p: &Profile,
    base: &str,
    path: &str,
    active: bool,
    confirmation: Option<&str>,
) -> Result<Value, String> {
    let url = format!("{base}{path}");
    let req = if path == "/api/admin/scan" {
        let post = core.http.post(url);
        match confirmation {
            Some(id) => post.header("X-Kuma-Confirm-Empty", id),
            None => post,
        }
    } else {
        core.http.get(url)
    };
    let response = req
        .header("Accept", "application/json")
        .bearer_auth(&p.token)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| OFFLINE)?;
    if active {
        let profile = p.clone();
        core.blocking(move |core| current(core, &profile)).await?;
    }
    match response.status().as_u16() {
        403..=405 if path.starts_with("/api/admin/scan") => return Err(SCAN_CLOSED.into()),
        401 | 403 => return Err("漫画访问密钥无效或权限不足，未更改原配置。".into()),
        200..=299 => (),
        408 | 429 | 500..=599 => return Err(OFFLINE.into()),
        _ => return Err(UNAVAILABLE.into()),
    }
    let bytes = read_bytes(response, MAX_JSON).await.map_err(|e| match e {
        super::ReadError::Network(_) => OFFLINE,
        super::ReadError::Limit => OVERSIZED,
    })?;
    let profile = p.clone();
    core.blocking(move |core| {
        if active {
            current(core, &profile)?;
        }
        serde_json::from_slice(&bytes).map_err(|_| INVALID.into())
    })
    .await
}

fn scan_status(data: &Value) -> Result<Value, String> {
    let timestamp = |name: &str| -> Result<Value, String> {
        match data.get(name) {
            Some(Value::Null) => Ok(Value::Null),
            Some(Value::String(s)) => Ok(json!(DateTime::parse_from_rfc3339(s)
                .map_err(|_| INVALID)?
                .to_utc()
                .to_rfc3339_opts(SecondsFormat::Millis, true))),
            _ => Err(INVALID.into()),
        }
    };
    let running = data["running"].as_bool().ok_or(INVALID)?;
    let error = match data.get("lastError") {
        Some(Value::String(s)) if !s.is_empty() => {
            json!("扫描未完成，现有目录已保留。请检查漫画目录和服务日志。")
        }
        Some(Value::String(_) | Value::Null) => Value::Null,
        _ => return Err(INVALID.into()),
    };
    let mut status = json!({"running":running,"lastStartedAt":timestamp("lastStartedAt")?,
        "lastCompletedAt":timestamp("lastCompletedAt")?,"lastError":error});
    if !running && !error.is_null() {
        let empty = &data["emptyScan"];
        if let (Some(id), Some(count)) = (
            empty["id"].as_str().filter(|s| EMPTY_SCAN.is_match(s)),
            empty["workCount"]
                .as_u64()
                .filter(|n| (1..=MAX_SAFE_INTEGER).contains(n)),
        ) {
            status["emptyScan"] = json!({"id":id, "workCount":count});
        }
    }
    Ok(status)
}

fn text<'a>(v: &'a Value, max: usize, token: &str) -> Option<&'a str> {
    v.as_str()
        .filter(|s| s.encode_utf16().count() <= max)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(token) && !s.contains('\0'))
}

fn duration(v: &Value) -> Option<&Value> {
    v.as_f64()
        .is_some_and(|n| n.is_finite() && n > 0.)
        .then_some(v)
}

// Only fixed endpoint shapes can receive a token. Canonicalized paths, never
// live proxy URLs or absolute host filenames, are stored in history snapshots.
pub(super) fn resource(raw: &str) -> Result<String, String> {
    if let Some((path, version)) = raw.split_once("?v=") {
        if !VERSION.is_match(version) || path.starts_with("/api/voice-comic/") {
            return Err(INVALID.into());
        }
        return Ok(format!("{}?v={version}", raw_resource(path)?));
    }
    raw_resource(raw)
}

// Never accept a query from the server's URL field. Generate it locally from
// the file revision so only the cache key changes, never the playback ID.
fn versioned(path: String, revision: &Value) -> String {
    match revision.as_str().filter(|v| VERSION.is_match(v)) {
        Some(v) if !path.starts_with("/api/voice-comic/") => format!("{path}?v={v}"),
        _ => path,
    }
}

fn raw_resource(raw: &str) -> Result<String, String> {
    if let Some(code) = raw
        .strip_prefix("/api/voice-comic/covers/")
        .filter(|id| CODE.is_match(id))
    {
        return Ok(format!("/api/voice-comic/covers/{code}"));
    }
    for prefix in ["/api/media/", "/api/assets/"] {
        if let Some(encoded) = raw.strip_prefix(prefix) {
            let id = encoded.replace("%3A", ":").replace("%3a", ":");
            if FILE.is_match(&id) {
                return Ok(format!("{prefix}{}", id.replace(':', "%3A")));
            }
        }
    }
    Err(INVALID.into())
}

fn parse_work(raw: &Value, p: &Profile) -> Result<Value, String> {
    let source = &p.id;
    let work = raw["id"]
        .as_str()
        .filter(|s| WORK.is_match(s) && !s.contains(&p.token))
        .ok_or(INVALID)?;
    let meta = &raw["metadataJson"];
    let mut metadata = json!({"provider":"voice-comic","voiceComicSourceId":source,"voiceComicBackendWorkId":work,
        "voiceComicEditions":{}, "voiceComicDurationsMs":{}});
    for key in [
        "work_name",
        "title",
        "circle",
        "maker_name",
        "created_at",
        "updated_at",
        "release",
        "product_id",
    ] {
        if let Some(v) = text(&meta[key], 32_768, &p.token) {
            metadata[key] = json!(v);
        }
    }
    for key in ["genres", "tags"] {
        if let Some(tags) = meta[key].as_array() {
            metadata[key] = Value::Array(
                tags.iter()
                    .filter_map(|v| {
                        text(v, 512, &p.token)
                            .or_else(|| text(&v["name"], 512, &p.token))
                            .map(|s| json!(s))
                    })
                    .take(500)
                    .collect(),
            );
        }
    }
    for key in ["durationMs", "totalDurationMs"] {
        if let Some(v) = duration(&meta[key]) {
            metadata[key] = v.clone();
        }
    }
    let mut ids = HashSet::new();
    let mut media = Vec::new();
    let (mut videos, mut audios, mut images) = (0, 0, 0);
    for file in raw["mediaFiles"].as_array().ok_or(INVALID)? {
        let remote = file["id"]
            .as_str()
            .filter(|s| FILE.is_match(s) && !s.contains(&p.token) && ids.insert(*s))
            .ok_or(INVALID)?;
        let path = file["relativePath"]
            .as_str()
            .filter(|s| {
                s.encode_utf16().count() <= 4096
                    && !s.chars().any(|c| c.is_ascii_control())
                    && !s.contains(&p.token)
            })
            .ok_or(INVALID)?;
        let url = raw_resource(file["url"].as_str().ok_or(INVALID)?)?;
        if url != format!("/api/media/{}", remote.replace(':', "%3A")) {
            return Err(INVALID.into());
        }
        let url = versioned(url, &file["mediaVersion"]);
        let id = format!("voice-comic:{source}:media:{remote}");
        match file["type"].as_str() {
            Some("video") => {
                videos += 1;
                metadata["voiceComicEditions"][&id] =
                    json!(if meta["voiceComicEditions"][remote] == "translated" {
                        "translated"
                    } else {
                        "original"
                    });
            }
            Some("audio") => audios += 1,
            Some("image") => images += 1,
            _ => return Err(INVALID.into()),
        }
        let ms = duration(&meta["voiceComicDurationsMs"][remote])
            .or_else(|| duration(&file["durationMs"]));
        if let Some(v) = ms {
            metadata["voiceComicDurationsMs"][&id] = v.clone();
        }
        let mut item = json!({"id":id, "path":id, "type":file["type"], "relativePath":path,
            "url":url, "streamUrl":null, "durationMs":ms});
        if let Some(bytes) = file["sizeBytes"]
            .as_u64()
            .filter(|n| *n <= MAX_SAFE_INTEGER)
        {
            item["sizeBytes"] = json!(bytes);
        }
        media.push(item);
    }
    let cover = match &raw["coverPath"] {
        Value::Null => Value::Null,
        Value::String(s) if !s.contains(&p.token) => {
            json!(versioned(raw_resource(s)?, &raw["coverVersion"]))
        }
        _ => return Err(INVALID.into()),
    };
    let field = |k: &str| text(&raw[k], 4096, &p.token);
    Ok(json!({
        "id":format!("voice-comic:{source}:work:{work}"),"sourceType":"manual",
        "externalId":field("externalId"), "rjCode":field("rjCode"),
        "workKind":if raw["workKind"]=="single_file" {"single_file"} else {"folder"},
        "language":"unknown", "creator":field("creator").or_else(|| field("circle")),
        "title":text(&raw["title"],32_768,&p.token), "coverPath":cover,
        "rootPaths":[], "audioCount":audios, "imageCount":images, "videoCount":videos,
        "hasSubtitles":false, "progress":0, "lastPlayedAt":null,
        "mediaFiles":media, "subtitleFiles":[], "metadataJson":metadata
    }))
}

fn attach_all(core: &Core, p: &Profile, works: &mut [Value]) -> Result<(), String> {
    let scope = p.scope();
    for work in works {
        attach_resources(core, p, &scope, work)?;
    }
    current(core, p)
}

fn attach_resources(core: &Core, p: &Profile, scope: &str, work: &mut Value) -> Result<(), String> {
    let proxy = |path: &Value, scope: &str, cache: bool, track: &Value| -> Result<Value, String> {
        let path = resource(path.as_str().ok_or(INVALID)?)?;
        let url = format!("{}{path}", p.url);
        Ok(json!(core
            .media
            .named_remote(&url, None, scope, cache, track)))
    };
    if !work["coverPath"].is_null() {
        work["coverPath"] = proxy(
            &work["coverPath"],
            &format!("{scope}:cover"),
            false,
            &Value::Null,
        )?;
    }
    for file in work["mediaFiles"].as_array_mut().ok_or(INVALID)? {
        file["url"] = proxy(&file["url"], scope, file["type"] != "image", file)?;
    }
    Ok(())
}

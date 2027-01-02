//! 自建库下载与音声漫画共用的无窗口客户端。密码只出现在加密配置和授权请求中。
use crate::{
    routes::{self, Kind, Plan, Preference},
    Core,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use url::{Host, Url};
use uuid::Uuid;

mod comic;
pub(crate) mod covers;
mod inventory;
mod nas;
mod native;
pub(crate) use inventory::contains_kikoeru;
pub(crate) use nas::work_id as rj_code;
pub(crate) use native::jobs::{clear_deleted_receipts, ensure_delete_idle};
mod tags;
#[cfg(test)]
mod tests;

pub use covers::cover;
#[cfg(target_os = "ios")]
pub(crate) fn restore_local_comics(core: &Core) -> Result<(), String> {
    let roots = comic::local::restore(core);
    let covers = comic::local::enrich::rebind_covers(core);
    roots.and(covers)
}

/// The native importers must use the same filtering and limits as the catalog.
pub mod comic_import {
    pub use super::comic::local::scan::{ignored, sidecar, MAX_DEPTH, MAX_FILES, MAX_METADATA};
    pub use crate::library::classify;
}

/// Only the native picker can provide a new root. IPC actions take saved IDs.
pub async fn add_local_comic_folder(
    core: &Arc<Core>,
    path: std::path::PathBuf,
) -> Result<Value, String> {
    comic::local::add(core, path).await
}

#[derive(Default)]
pub(crate) struct State {
    downloads: Mutex<nas::Downloads>,
    pub(crate) native_jobs: native::jobs::State,
    setup: tokio::sync::Mutex<()>,
    catalog: Mutex<comic::Catalog>,
    local_scan: tokio::sync::Mutex<()>,
    local_enrich: comic::local::enrich::Requests,
    active_scope: Mutex<Option<String>>,
    covers: covers::Cache,
    tags: tags::Requests,
}

pub fn init(db: &rusqlite::Connection) -> Result<(), String> {
    comic::local::init(db)?;
    comic::local::enrich::init(db)?;
    native::jobs::init(db)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS voice_comic_history (
            source_id TEXT NOT NULL, work_id TEXT NOT NULL,
            snapshot_json TEXT NOT NULL, last_media_id TEXT NOT NULL,
            last_played_at TEXT NOT NULL, PRIMARY KEY (source_id, work_id)
        );
        CREATE TABLE IF NOT EXISTS voice_comic_dlsite_tags (
            code TEXT PRIMARY KEY, tags_json TEXT NOT NULL, fetched_at INTEGER NOT NULL
        );",
    )
    .map_err(|e| e.to_string())
}

pub async fn dispatch(core: &Arc<Core>, channel: &str, payload: Value) -> Result<Value, String> {
    match channel.split_once(':') {
        Some(("nasDownload", action)) => nas::dispatch(core, action, payload).await,
        Some(("voiceComic", action)) => comic::dispatch(core, action, payload).await,
        _ => Err("未知的服务请求。".into()),
    }
}

impl State {
    pub(crate) fn invalidate_media(&self, key: &str) {
        if matches!(key, "voiceComic.enabled" | "voiceComic.localOnlineMetadata") {
            self.local_enrich.cancel();
        }
        // Profile setup already holds the catalog lock and clears it itself.
        // Toggling the library also discards its cursor and in-flight results.
        if key == "voiceComic.enabled" {
            if let Ok(mut catalog) = self.catalog.lock() {
                catalog.clear();
            }
        }
        if key == "voiceComic.enabled" || key == Service::Comic.key() {
            if let Ok(mut scope) = self.active_scope.lock() {
                *scope = None;
            }
        }
    }
}

pub fn check_scope(core: &Core, scope: &str) -> bool {
    // Every chunk is checked. Keep only the non-reversible identity between
    // reads and invalidate it on every successful config write or toggle.
    let Ok(mut slot) = core.services.active_scope.lock() else {
        return false;
    };
    if slot.is_none() {
        let Ok(profile) = comic::session(core) else {
            return false;
        };
        *slot = Some(profile.scope());
    }
    slot.as_deref() == Some(scope.strip_suffix(":cover").unwrap_or(scope))
}

pub(crate) async fn active_media(core: &Arc<Core>, scope: &str) -> bool {
    // A fresh profile lookup can open the system vault. Only a warm,
    // uncontended identity check belongs on the streaming thread.
    if let Ok(slot) = core.services.active_scope.try_lock() {
        if let Some(active) = slot.as_deref() {
            return active == scope.strip_suffix(":cover").unwrap_or(scope);
        }
    }
    let scope = scope.to_owned();
    core.blocking(move |core| Ok(check_scope(core, &scope)))
        .await
        .unwrap_or(false)
}

pub(crate) fn media_token(core: &Core, scope: &str, url: &str) -> Result<String, String> {
    let profile = comic::session(core)?;
    validate_media(&profile, scope, url)?;
    Ok(profile.token)
}

fn validate_media(profile: &Profile, scope: &str, url: &str) -> Result<(), String> {
    if profile.scope() != scope.strip_suffix(":cover").unwrap_or(scope)
        || !url
            .strip_prefix(&profile.url)
            .is_some_and(|tail| comic::resource(tail).is_ok_and(|path| path == tail))
    {
        return Err("音声漫画来源已更改，请重新选择。".into());
    }
    Ok(())
}

const MAX_JSON: usize = 8 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

enum ReadError {
    Limit,
    Network(reqwest::Error),
}

async fn read_bytes(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, ReadError> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(ReadError::Limit);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(ReadError::Network)? {
        if bytes.len() + chunk.len() > limit {
            return Err(ReadError::Limit);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn identifier(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

#[derive(Clone, Copy, PartialEq)]
enum Service {
    Nas,
    Comic,
}

impl Service {
    fn key(self) -> &'static str {
        match self {
            Self::Nas => "nasDownload.profiles",
            Self::Comic => "voiceComic.profiles",
        }
    }

    fn private_host(self, url: &Url) -> bool {
        if routes::private_http_ip(url) {
            return true;
        }
        if self != Self::Comic {
            return false;
        }
        match url.host() {
            Some(Host::Ipv4(ip)) => ip.is_link_local(),
            Some(Host::Ipv6(ip)) => ip.is_unicast_link_local(),
            Some(Host::Domain(host)) => {
                host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    || [".localhost", ".local", ".lan", ".home.arpa"]
                        .iter()
                        .any(|s| host.ends_with(s))
            }
            _ => false,
        }
    }

    fn normalize(self, raw: &str) -> Result<String, String> {
        let invalid = match self {
            Self::Nas => "下载服务地址只能使用 HTTP 或 HTTPS，不能包含账号、密码、查询参数或片段。",
            Self::Comic => "请填写 HTTPS 服务地址，或局域网 HTTP 地址。地址不能包含账户、密码、查询参数或片段。",
        };
        let input = raw.trim();
        if raw.len() > 2048
            || input.contains(['\\', '?', '#'])
            || input.chars().any(|c| c.is_control() || c.is_whitespace())
            || !input.contains("://")
        {
            return Err(invalid.into());
        }
        let url = Url::parse(input).map_err(|_| invalid)?;
        if !url.has_host()
            || !matches!(url.scheme(), "https" | "http")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(invalid.into());
        }
        if url.scheme() == "http" && !self.private_host(&url) {
            return Err(if self == Self::Nas {
                "公网下载服务必须使用 HTTPS，HTTP 请填写局域网、回环或 Tailscale 私网 IP。"
            } else {
                invalid
            }
            .into());
        }
        Ok(url.as_str().trim_end_matches('/').to_owned())
    }

    fn valid_token(self, token: &str) -> bool {
        match self {
            Self::Comic => identifier(token, 32, 256),
            Self::Nas => {
                (1..=4096).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_graphic())
            }
        }
    }

    fn read(self, core: &Core) -> Result<Profiles, String> {
        let Some(saved) = core.secret(self.key())? else {
            return Ok(Profiles::default());
        };
        self.parse_profiles(&saved)
    }

    fn parse_profiles(self, saved: &str) -> Result<Profiles, String> {
        let invalid = "保存的服务配置无效，请重新连接。";
        let profiles: Profiles = serde_json::from_str(saved).map_err(|_| invalid)?;
        if profiles.entries.iter().any(|(url, p)| {
            url != &p.url
                || self.normalize(url).as_ref() != Ok(url)
                || !self.valid_token(&p.token)
                || !identifier(&p.id, 1, 128)
                || (self == Self::Comic && p.id == "local")
        }) || profiles.active.is_some() && profiles.current().is_none()
        {
            return Err(invalid.into());
        }
        Ok(profiles)
    }
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Profiles {
    active: Option<String>,
    entries: BTreeMap<String, Profile>,
    // The old downloader and its routing credentials survive switching modes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    native: Option<native::Target>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    routes: BTreeMap<String, Preference>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Profile {
    id: String,
    url: String,
    token: String,
}

impl Profile {
    fn scope(&self) -> String {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(json!([self.id, self.url, self.token]).to_string());
        format!("voice-comic:{}", hex::encode(hash))
    }
}

impl Profiles {
    fn current(&self) -> Option<&Profile> {
        self.active.as_ref().and_then(|url| self.entries.get(url))
    }

    fn public(&self, service: Service) -> Value {
        let url = self.active.as_deref().unwrap_or_default();
        let other: Vec<_> = self.entries.keys().filter(|key| *key != url).collect();
        let mut result = match service {
            Service::Nas if self.native.is_some() => {
                let target = self.native.as_ref().unwrap();
                json!({"mode":"native","serviceUrl":target.base,"hasToken":false,
                    "kikoeruRootId":target.root_id,"rootFolderName":target.folder,
                    "watcherEnabled":target.watcher,
                    "independentServiceUrl":url, "independentHasToken":self.active.is_some()})
            }
            Service::Nas => json!({"serviceUrl": url, "hasToken": self.active.is_some()}),
            Service::Comic => {
                json!({"serviceUrl": url, "configured": self.active.is_some(), "needsSetup": self.active.is_none()})
            }
        };
        if !other.is_empty() {
            result["otherServiceUrls"] = json!(other);
        }
        result
    }

    // Nothing is persisted before server verification. A URL change cannot inherit
    // credentials from the previous active profile, including a different URL prefix.
    fn select(&mut self, service: Service, input: &Value) -> Result<(), String> {
        let raw = input["serviceUrl"].as_str().ok_or("服务配置无效。")?;
        if service == Service::Nas {
            self.native = None;
        }
        let token = input
            .get("token")
            .map(|v| v.as_str().map(str::trim).ok_or("访问凭据格式无效。"))
            .transpose()?;
        if raw.trim().is_empty() && service == Service::Nas {
            if let Some(url) = self.active.take() {
                self.entries.remove(&url);
                self.routes
                    .retain(|base, pref| base != &url && pref.alternate != url);
            }
            return Ok(());
        }
        let url = service.normalize(raw)?;
        if let Some(token) = token.filter(|t| !t.is_empty() || service == Service::Comic) {
            if !service.valid_token(token) {
                return Err("访问凭据格式无效。".into());
            }
            let entry = self.entries.entry(url.clone()).or_insert_with(|| Profile {
                id: Uuid::new_v4().to_string(),
                url: url.clone(),
                token: String::new(),
            });
            if entry.token != token {
                self.routes
                    .retain(|base, pref| base != &url && pref.alternate != url);
            }
            entry.token = token.to_owned();
        } else if !self.entries.contains_key(&url) {
            return Err(match service {
                Service::Nas => "请填写该下载服务的 API 令牌。",
                Service::Comic => "请填写该音声漫画服务的访问密钥。",
            }
            .into());
        }
        self.active = Some(url);
        Ok(())
    }

    fn save(&self, service: Service, core: &Core) -> Result<(), String> {
        let bytes = serde_json::to_string(self).map_err(|_| "服务配置无效。")?;
        core.set_secret(service.key(), &bytes)
    }
}

mod history;
mod routing;
pub(crate) use routing::{media_plan, routes};

/// Host-only import. The desktop host validates ownership and permissions
/// before calling this function. No renderer channel bypasses verification.
pub fn import_nas(core: &Core, input: &Value) -> Result<(), String> {
    if !input.as_object().is_some_and(|obj| obj.len() == 2)
        || !["serviceUrl", "token"]
            .iter()
            .all(|k| input[k].as_str().is_some_and(|s| !s.trim().is_empty()))
    {
        return Err("下载服务配置无效。".into());
    }
    let mut state = core
        .services
        .downloads
        .lock()
        .map_err(|_| "无法读取自建库下载状态。")?;
    let mut profiles = Service::Nas.read(core)?;
    profiles.select(Service::Nas, input)?;
    profiles.save(Service::Nas, core)?;
    state.revision += 1;
    state.did_save();
    Ok(())
}

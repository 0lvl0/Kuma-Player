//! Kikoeru and ASMR.ONE share a catalog protocol, but only the four official
//! ASMR origins share an account. No API secrets cross the renderer boundary.

mod catalog;
mod delete;
pub(crate) mod native;
mod playlists;
mod session;
#[cfg(test)]
mod tests;

use crate::{library, Core};
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard, Weak,
    },
    time::{Duration, Instant},
};
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

const MIRRORS: [&str; 4] = [
    "https://api.asmr.one",
    "https://api.asmr-100.com",
    "https://api.asmr-200.com",
    "https://api.asmr-300.com",
];
const CDN: [&str; 3] = [
    "raw.kiko-play-niptan.one",
    "fast.kiko-play-niptan.one",
    "large.kiko-play-niptan.one",
];
const MAX_SAFE_INT: u64 = (1 << 53) - 1;
pub(crate) const REMOVED_ROOT_PREFIX: &str = "kikoeru:removed:";

#[derive(Default)]
pub(crate) struct State {
    pending_delete: Mutex<Option<delete::Confirmation>>,
    grant_epoch: Arc<AtomicU64>,
    probes: AsyncMutex<Option<(Instant, Vec<Value>)>>,
    renewals: Mutex<HashMap<[u8; 32], session::Renewal>>,
    sync_versions: Mutex<HashMap<String, Arc<AsyncMutex<u64>>>>,
}

impl State {
    pub(crate) fn grant_epoch(&self) -> u64 {
        self.grant_epoch.load(Ordering::Acquire)
    }
}

pub(crate) fn init(db: &Connection) -> Result<State, String> {
    // Only the fingerprint of each exact URL returned by the API is persisted.
    // A saved queue is playable after restart without trusting URLs from IPC.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS kikoeru_accounts (
            base TEXT PRIMARY KEY, username TEXT NOT NULL, credentials BLOB NOT NULL
         );
         CREATE TABLE IF NOT EXISTS kikoeru_routes (
            root_id INTEGER PRIMARY KEY REFERENCES library_roots(id) ON DELETE CASCADE,
            base TEXT NOT NULL, username TEXT, preference TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS kikoeru_resources (
            scope TEXT NOT NULL, digest BLOB NOT NULL, work_id TEXT NOT NULL,
            PRIMARY KEY(scope, digest, work_id)
         ) WITHOUT ROWID;
         CREATE TEMP TABLE kikoeru_revocations (
            server BLOB NOT NULL, root_id INTEGER
         );",
    )
    .map_err(db_error)?;
    // One catalog connection owns all mutations. Invalidate before releasing
    // its mutex, including raw SQL, source rebinding and account replacement.
    // A rollback only forces an extra check. None of these triggers persist.
    let grant_epoch = Arc::new(AtomicU64::new(1));
    let changed = grant_epoch.clone();
    db.create_scalar_function(
        "invalidate_kuma_grants",
        0,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8,
        move |_| {
            changed.fetch_add(1, Ordering::Release);
            Ok(0)
        },
    )
    .map_err(db_error)?;
    db.execute_batch(
        "CREATE TEMP TRIGGER grant_root_change AFTER UPDATE OF id,path,type,status ON main.library_roots
         WHEN (OLD.type='kikoeru' OR NEW.type='kikoeru') AND
              (OLD.id!=NEW.id OR OLD.path!=NEW.path OR OLD.type!=NEW.type OR
               (OLD.status='removed')!=(NEW.status='removed'))
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_root_delete AFTER DELETE ON main.library_roots WHEN OLD.type='kikoeru'
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_root_add AFTER INSERT ON main.library_roots WHEN NEW.type='kikoeru'
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_login AFTER INSERT ON main.kikoeru_accounts
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_account_change AFTER UPDATE ON main.kikoeru_accounts
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_logout AFTER DELETE ON main.kikoeru_accounts
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_withdraw AFTER DELETE ON main.kikoeru_resources
         BEGIN SELECT invalidate_kuma_grants(); END;
         CREATE TEMP TRIGGER grant_change AFTER UPDATE ON main.kikoeru_resources
         BEGIN SELECT invalidate_kuma_grants(); END;"
    ).map_err(db_error)?;
    Ok(State {
        grant_epoch,
        ..State::default()
    })
}

fn db_error(_: rusqlite::Error) -> String {
    invalid("无法读写 Kikoeru 资料库。")
}

fn database(core: &Core) -> Result<MutexGuard<'_, Connection>, String> {
    core.db
        .lock()
        .map_err(|_| invalid("Kikoeru 资料库不可用。"))
}

fn invalid(message: &str) -> String {
    format!("KIKOERU_ERROR:incompatible:{message}")
}

fn auth(message: &str) -> String {
    format!("KIKOERU_ERROR:auth_required:{message}")
}

fn offline(message: &str) -> String {
    format!("KIKOERU_ERROR:offline:{message}")
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn clean(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn integer(value: &Value) -> Option<u64> {
    value.as_u64().filter(|n| *n <= MAX_SAFE_INT)
}

fn count(value: &Value) -> Option<u64> {
    integer(value).or_else(|| {
        let text = value.as_str()?;
        text.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| text.parse::<u64>().ok())?
            .filter(|n| *n <= MAX_SAFE_INT)
    })
}

fn positive(value: &Value) -> Result<u64, String> {
    integer(value)
        .filter(|n| *n > 0)
        .ok_or_else(|| invalid("请填写有效的正整数。"))
}

fn page_param(p: &Value, key: &str, default: u64, max: u64) -> Result<u64, String> {
    let n = p.get(key).map(positive).transpose()?.unwrap_or(default);
    if n > max {
        return Err(invalid(&format!("{key} 不能超过 {max}。")));
    }
    Ok(n)
}

fn identifier(value: &Value) -> Result<String, String> {
    let id = if let Some(s) = value.as_str() {
        s.trim().to_owned()
    } else {
        integer(value)
            .ok_or_else(|| invalid("无效的作品或播放列表编号。"))?
            .to_string()
    };
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(invalid("无效的作品或播放列表编号。"));
    }
    Ok(id)
}

// JS encodeURIComponent for the existing work, media and playlist cache IDs.
fn component(value: &str) -> String {
    use std::fmt::Write;
    let mut encoded = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            encoded.push(b as char)
        } else {
            write!(encoded, "%{b:02X}").unwrap();
        }
    }
    encoded
}

fn http(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.host().is_some()
}

fn check_transport(url: &Url) -> Result<(), String> {
    if url.scheme() == "https" || (url.scheme() == "http" && crate::routes::private_http_ip(url)) {
        return Ok(());
    }
    Err(invalid(
        "公网和域名地址请使用 HTTPS。Kikoeru 的 HTTP 地址只接受局域网、回环或 Tailscale 私网 IP。",
    ))
}

pub(crate) fn normalize(raw: &str) -> Result<String, String> {
    let input = raw.trim();
    let authority = input.split('/').next().unwrap_or_default();
    let bare = authority.rsplit_once(':').is_some_and(|(host, port)| {
        !host.is_empty() && !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit())
    });
    let parsed = if bare {
        Url::parse(&format!("http://{input}"))
    } else {
        Url::parse(input)
    };
    let url = parsed.map_err(|_| invalid("请填写有效的 HTTP 或 HTTPS 服务地址。"))?;
    if !http(&url) || url.query().is_some() || url.fragment().is_some() {
        return Err(invalid(
            "请填写不含账号、密码、查询参数或锚点的 HTTP 或 HTTPS 服务地址。",
        ));
    }
    let host = url.host_str().unwrap_or_default();
    let mirror = format!("https://{host}");
    let site = matches!(
        host.strip_prefix("www.").unwrap_or(host),
        "asmr.one" | "asmr-100.com" | "asmr-200.com" | "asmr-300.com"
    );
    if site || MIRRORS.contains(&mirror.as_str()) {
        if url.port().is_some() || !matches!(url.path(), "/" | "/works" | "/works/") {
            return Err(invalid("ASMR.ONE 请填写网站或 API 根地址。"));
        }
        return Ok(if site { MIRRORS[2].to_owned() } else { mirror });
    }
    check_transport(&url)?;
    let trimmed = url.path().trim_end_matches('/');
    let path = trimmed
        .strip_suffix("/works")
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    Ok(format!("{}{path}", url.origin().ascii_serialization()))
}

pub(crate) fn is_asmr(base: &str) -> bool {
    MIRRORS.contains(&base.strip_suffix('/').unwrap_or(base))
}

pub(crate) fn is_allowed_resource(base: &str, url: &str) -> bool {
    let (Ok(root), Ok(resource)) = (Url::parse(base), Url::parse(url)) else {
        return false;
    };
    if !http(&root) || !http(&resource) || check_transport(&root).is_err() {
        return false;
    }
    root.origin() == resource.origin()
        || (is_asmr(base)
            && resource.scheme() == "https"
            && resource.port().is_none()
            && (CDN.contains(&resource.host_str().unwrap_or_default())
                || is_asmr(&resource.origin().ascii_serialization())))
}

fn api_resource(base: &str, url: &str) -> bool {
    let (Ok(server), Ok(resource)) = (Url::parse(base), Url::parse(url)) else {
        return false;
    };
    http(&resource)
        && check_transport(&resource).is_ok()
        && server.origin() == resource.origin()
        && resource
            .path()
            .starts_with(&format!("{}/api/", server.path().trim_end_matches('/')))
}

fn resolve_resource(base: &str, raw: &str) -> Result<String, String> {
    if raw.len() > crate::media::MAX_URL {
        return Err(invalid("媒体地址过长。"));
    }
    let root = Url::parse(&format!("{base}/")).map_err(|_| invalid("服务地址无效。"))?;
    let mut resolved = root
        .join(raw)
        .map_err(|_| invalid("Kikoeru 返回了无效 URL。"))?;
    if !is_allowed_resource(base, resolved.as_str()) {
        return Err(invalid("Kikoeru 返回了未授权的媒体地址。"));
    }
    // Stock Kikoeru emits absolute /api paths even behind reverse proxies.
    if root.path() != "/"
        && resolved.path().starts_with("/api/")
        && root.origin() == resolved.origin()
        && !api_resource(base, resolved.as_str())
    {
        resolved.set_path(&format!(
            "{}{}",
            root.path().trim_end_matches('/'),
            resolved.path()
        ));
    }
    if resolved.as_str().len() > crate::media::MAX_URL {
        return Err(invalid("媒体地址过长。"));
    }
    Ok(resolved.into())
}

#[derive(Clone, PartialEq, Eq)]
struct Root {
    id: u64,
    base: String,
    username: Option<String>,
    revision: u64,
}

impl Root {
    // The media gateway may validate many covers in one frame. Avoid the
    // full library summary (including per-root work counts) on this path.
    const ACTIVE: &'static str = "SELECT r.id, r.path, a.username,
         (SELECT coalesce(max(rowid),0) FROM kikoeru_revocations WHERE root_id=r.id)
         FROM library_roots r
         LEFT JOIN kikoeru_accounts a ON a.base=r.path
         WHERE r.type='kikoeru' AND r.status!='removed'";

    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            base: row.get(1)?,
            username: row.get(2)?,
            revision: row.get(3)?,
        })
    }

    fn from_db(db: &Connection, id: u64) -> Result<Self, String> {
        let mut statement = db
            .prepare_cached(&format!("{} AND r.id=?1", Self::ACTIVE))
            .map_err(db_error)?;
        statement
            .query_row([id], Self::read)
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| invalid("Kikoeru 来源不存在或已被移除。"))
    }

    fn check(&self, db: &Connection) -> Result<(), String> {
        let other = Self::from_db(db, self.id)?;
        if *self != other {
            return Err(invalid("来源或账号已切换，请重新打开作品或播放列表。"));
        }
        Ok(())
    }

    async fn check_current(&self, core: &Arc<Core>) -> Result<(), String> {
        let root = self.clone();
        core.blocking(move |core| root.check(&*database(core)?))
            .await
    }

    fn scope(&self) -> String {
        let mut digest = Sha256::new();
        digest.update(self.id.to_be_bytes());
        // Switching an official ASMR node verifies the account before commit.
        // Keep previously saved work grants for that same account on the new
        // route, without treating user-configured servers as interchangeable.
        let site = if is_asmr(&self.base) {
            "asmr.one"
        } else {
            &self.base
        };
        digest.update(site.as_bytes());
        digest.update([0]);
        digest.update(self.username.as_deref().unwrap_or_default().as_bytes());
        format!("kikoeru:{}", hex::encode(digest.finalize()))
    }

    fn resource_digest(&self, url: &str) -> [u8; 32] {
        let key = if is_asmr(&self.base) {
            url.strip_prefix(&self.base)
                .filter(|s| s.starts_with("/api/"))
                .unwrap_or(url)
        } else {
            url
        };
        Sha256::digest(key.as_bytes()).into()
    }

    fn work_key(&self, id: &str) -> String {
        format!("kikoeru:root-{}:{}", self.id, component(id))
    }

    fn image_handle(&self, core: &Core, url: &str, scope: &str, work_id: Option<&str>) -> String {
        // Only exact canonical URLs are reversible. Signed/custom paths,
        // leading zeroes, CDNs and other mirrors keep every original byte.
        if let Some(id) = url
            .strip_prefix(&self.base)
            .and_then(|s| s.strip_prefix("/api/cover/"))
            .and_then(|s| s.strip_suffix(self.cover_suffix()))
        {
            if let Ok(work) = id.parse::<u64>() {
                if work.to_string() == id && work_id == Some(self.work_key(id).as_str()) {
                    return core.media.cover(self.id, work, scope, url);
                }
            }
        }
        core.remote_url(url, None, scope, false)
    }

    fn cover_suffix(&self) -> &'static str {
        if is_asmr(&self.base) {
            ".jpg?type=main"
        } else {
            ""
        }
    }
}

pub(crate) fn image_handle(
    core: &Core,
    url: &str,
    work_id: Option<&str>,
) -> Result<String, String> {
    let (root, scope) = resource_owner(core, url, work_id)?;
    Ok(root.image_handle(core, url, &scope, work_id))
}

pub(crate) fn registered_cover(
    db: &Connection,
    root_id: u64,
    work: u64,
) -> Option<(String, String)> {
    let root = Root::from_db(db, root_id).ok()?;
    let url = format!("{}/api/cover/{work}{}", root.base, root.cover_suffix());
    let (owner, scope) =
        resource_owner_in(db, &url, Some(&root.work_key(&work.to_string()))).ok()?;
    (owner.id == root.id).then_some((url, scope))
}

// A collection only remembers a card. It never grants access to a new URL.
// Reuse the caller's transaction because the library already holds core.db.
pub(crate) fn collection_source(
    db: &Connection,
    stable: &str,
    upstream: &Value,
    base: &str,
    cover: Option<&str>,
) -> Result<(u64, String), String> {
    let mismatch = || "远程作品与来源不匹配，请重新打开作品。".to_owned();
    let id = stable
        .strip_prefix("kikoeru:root-")
        .and_then(|s| s.split_once(':'))
        .and_then(|(root, _)| root.parse::<u64>().ok())
        .ok_or_else(mismatch)?;
    let root = Root::from_db(db, id)?;
    let work = identifier(upstream)?;
    if root.base != base || root.work_key(&work) != stable {
        return Err(mismatch());
    }
    if let Some(url) = cover {
        let (owner, _) = resource_owner_in(db, url, Some(stable))?;
        if owner.id != root.id {
            return Err(mismatch());
        }
    }
    Ok((id, work))
}

/// Resolve grants locally without opening the credential store or contacting
/// the network. History, thumbnails and cache indicators share this check.
pub(crate) fn resource_scope(
    core: &Core,
    url: &str,
    work_id: Option<&str>,
) -> Result<String, String> {
    resource_owner(core, url, work_id).map(|(_, scope)| scope)
}

// Bind all requests in one self-hosted library inventory check to the same logical sources.
// Token renewal and LAN/WAN changes do not change an account's identity.
#[derive(PartialEq, Eq)]
pub(crate) struct InventorySources(Vec<Root>);

pub(crate) fn inventory_scopes(db: &Connection) -> Result<InventorySources, String> {
    let mut query = db
        .prepare_cached(&format!("{} AND r.asmr=0 ORDER BY r.id", Root::ACTIVE))
        .map_err(db_error)?;
    let roots = query.query_map([], Root::read).map_err(db_error)?;
    Ok(InventorySources(
        roots.collect::<rusqlite::Result<_>>().map_err(db_error)?,
    ))
}

impl InventorySources {
    pub(crate) async fn search(
        &self,
        core: &Arc<Core>,
        root_id: u64,
        code: &str,
    ) -> Result<Value, String> {
        let root = self
            .0
            .iter()
            .find(|r| r.id == root_id)
            .ok_or_else(|| invalid("Kikoeru 来源已切换。"))?;
        request_catalog(
            core,
            root.clone(),
            "kikoeru:listWorks",
            &json!({
                "rootId": root_id, "query":code, "page":1, "pageSize":100
            }),
        )
        .await
    }
}

// A suspended queue must not acquire a different user's grants when playback
// advances. Snapshot one identity per source, never per track or time event.
pub(crate) fn playback_scopes(core: &Core) -> Result<HashMap<u64, String>, String> {
    let db = database(core)?;
    playback_scopes_in(&db)
}

pub(crate) fn playback_scopes_in(db: &Connection) -> Result<HashMap<u64, String>, String> {
    let mut query = db.prepare_cached(Root::ACTIVE).map_err(db_error)?;
    let mut scopes = HashMap::new();
    for root in query.query_map([], Root::read).map_err(db_error)? {
        let root = root.map_err(db_error)?;
        scopes.insert(root.id, root.scope());
    }
    Ok(scopes)
}

pub(crate) fn queue_scope(core: &Core, work_id: &str) -> Result<String, String> {
    if !work_id.starts_with("kikoeru:") {
        return Ok(String::new());
    }
    let id = work_id
        .strip_prefix("kikoeru:root-")
        .and_then(|s| s.split_once(':'))
        .and_then(|(s, _)| s.parse::<u64>().ok())
        .ok_or_else(|| invalid("作品来源无效。"))?;
    let db = database(core)?;
    Root::from_db(&db, id).map(|root| root.scope())
}

pub(crate) fn playback_grant(db: &Connection, url: &str, work: &str, expected: &str) -> bool {
    resource_owner_in(db, url, Some(work)).is_ok_and(|(_, scope)| scope == expected)
}

pub(crate) fn active_grant(db: &Connection, url: &str, scope: &str) -> bool {
    resource_owner_in(db, url, None).is_ok_and(|(_, current)| current == scope)
}

fn resource_owner(core: &Core, url: &str, work_id: Option<&str>) -> Result<(Root, String), String> {
    resource_owner_in(&*database(core)?, url, work_id)
}

fn resource_owner_in(
    db: &Connection,
    url: &str,
    work_id: Option<&str>,
) -> Result<(Root, String), String> {
    if url.len() > crate::media::MAX_URL {
        return Err(invalid("媒体地址过长。"));
    }
    let mut query = db.prepare_cached(Root::ACTIVE).map_err(db_error)?;
    for row in query.query_map([], Root::read).map_err(db_error)? {
        let root = row.map_err(db_error)?;
        if !is_allowed_resource(&root.base, url) {
            continue;
        }
        let scope = root.scope();
        let digest = root.resource_digest(url);
        let registered: bool = db
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM kikoeru_resources
                 WHERE scope=?1 AND digest=?2 AND (?3 IS NULL OR work_id=?3))",
            )
            .map_err(db_error)?
            .query_row(params![scope, &digest[..], work_id], |r| r.get(0))
            .map_err(db_error)?;
        if registered {
            return Ok((root, scope));
        }
    }
    Err(invalid("媒体地址未获当前账号授权，请重新打开作品。"))
}

/// Permit only a URL previously returned for this account and source. A CDN
/// URL is playable but never inherits a token, even on an official mirror.
pub async fn authorize(
    core: &Arc<Core>,
    url: &str,
    work_id: Option<&str>,
) -> Result<(Option<String>, String), String> {
    let access = authorize_read(core, url, work_id, None).await?;
    Ok((access.token, access.scope))
}

pub(crate) struct ReadAccess {
    pub token: Option<String>,
    pub scope: String,
    pub retry: Option<session::ReadRetry>,
}

pub(crate) async fn authorize_read(
    core: &Arc<Core>,
    url: &str,
    work_id: Option<&str>,
    expected_scope: Option<&str>,
) -> Result<ReadAccess, String> {
    authorize_at(core, url, work_id, expected_scope, None).await
}

pub(crate) async fn authorize_at(
    core: &Arc<Core>,
    url: &str,
    work_id: Option<&str>,
    expected_scope: Option<&str>,
    endpoint: Option<&str>,
) -> Result<ReadAccess, String> {
    let requested = Instant::now();
    let path = url.to_owned();
    let work = work_id.map(str::to_owned);
    let (root, scope) = core
        .blocking(move |core| resource_owner(core, &path, work.as_deref()))
        .await?;
    if expected_scope.is_some_and(|expected| expected != scope) {
        return Err(auth("账号已切换，请重新打开作品。"));
    }
    if !api_resource(&root.base, url) {
        return Ok(ReadAccess {
            token: None,
            scope,
            retry: None,
        });
    }
    let base = endpoint.unwrap_or(&root.base).to_owned();
    session::read_access_at(core, root, scope, requested, base).await
}

#[cfg(test)]
use session::{get_json, token_for};
pub(crate) use session::{
    inventory_response,
    routing::{media_plan, route_for, routes},
};

pub async fn dispatch(core: &Arc<Core>, channel: &str, payload: Value) -> Result<Value, String> {
    match channel {
        "kikoeru:accounts" => core.blocking(session::accounts).await,
        "kikoeru:removeConnection" => {
            core.blocking(move |core| session::remove_connection(core, &payload))
                .await
        }
        "kikoeru:connect" => session::connect(core, &payload).await,
        "kikoeru:prepareDelete" => delete::prepare(core, &payload).await,
        "kikoeru:deleteWork" => delete::execute(core, &payload).await,
        "kikoeru:asmrProbe" => {
            if payload.get("force").is_some_and(|v| !v.is_boolean()) {
                return Err(invalid("测速参数无效。"));
            }
            Ok(Value::Array(
                session::probes(core, payload["force"] == true).await,
            ))
        }
        "kikoeru:listWorks" | "kikoeru:listTags" | "kikoeru:getWork" | "kikoeru:getTracks" => {
            let id = positive(&payload["rootId"])?;
            let root = core
                .blocking(move |core| Root::from_db(&*database(core)?, id))
                .await?;
            request_catalog(core, root, channel, &payload).await
        }
        key if key.starts_with("asmrPlaylists:") => playlists::dispatch(core, key, &payload).await,
        _ => Err(invalid("不支持的 Kikoeru 操作。")),
    }
}

// Metadata enrichment must use the original account, and a failed optional
// lookup must not mark a working playback source as unreachable.
pub(crate) async fn offline_detail(
    core: &Arc<Core>,
    root_id: u64,
    scope: &str,
    work: &str,
) -> Option<Value> {
    let root = core
        .blocking(move |core| Root::from_db(&*database(core)?, root_id))
        .await
        .ok()?;
    if root.scope() != scope {
        return None;
    }
    let id = work.strip_prefix(&format!("kikoeru:root-{root_id}:"))?;
    let request = catalog::Request::Work(identifier(&json!(id)).ok()?);
    let result = catalog::request(core, &root, request).await.ok()?;
    (result["id"] == work).then_some(result)
}

async fn request_catalog(
    core: &Arc<Core>,
    root: Root,
    channel: &str,
    payload: &Value,
) -> Result<Value, String> {
    let request = catalog::validate(channel, payload, is_asmr(&root.base))?;
    let result = catalog::request(core, &root, request).await;
    let mark = channel != "kikoeru:listTags";
    core.blocking(move |core| {
        let db = database(core)?;
        root.check(&db)?;
        if mark {
            let reason = result
                .as_ref()
                .err()
                .map(|message| message.splitn(3, ':').nth(2).unwrap_or(message));
            library::mark_remote(&db, root.id, reason)?;
        }
        result
    })
    .await
}

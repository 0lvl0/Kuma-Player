use super::*;
mod connections;
pub(super) use connections::remove_connection;
pub(crate) mod routing;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Response;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, PartialEq, Clone)]
pub(super) struct Session {
    username: String,
    pub(super) token: String,
    password: String,
}

fn key(base: &str, username: &str) -> String {
    format!("kikoeru:{base}\n{username}")
}

impl Session {
    async fn read(core: &Arc<Core>, base: &str) -> Result<Option<Self>, String> {
        let base = base.to_owned();
        core.blocking(move |core| Session::load(core, &*database(core)?, &base))
            .await
    }

    fn load(core: &Core, db: &Connection, base: &str) -> Result<Option<Self>, String> {
        // Older databases can still contain public HTTP roots. Never unseal
        // their credentials for a background renewal or a routed media read.
        check_transport(&Url::parse(base).map_err(|_| invalid("服务地址无效。"))?)?;
        let row: Option<(String, Vec<u8>)> = db
            .query_row(
                "SELECT username, credentials FROM kikoeru_accounts WHERE base=?1",
                [base],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_error)?;
        let Some((username, cipher)) = row else {
            return Ok(None);
        };
        let data = core
            .unseal(&key(base, &username), &cipher)
            .map_err(|e| auth(&e))?;
        serde_json::from_str::<Session>(&data)
            .map(Some)
            .map_err(|_| auth("保存的登录信息暂不可用，请在服务器设置中重新登录。"))
    }

    pub(super) fn save(&self, core: &Core, db: &Connection, base: &str) -> Result<(), String> {
        let data = serde_json::to_string(self).map_err(|_| invalid("登录信息无效。"))?;
        let encrypted = core
            .seal(&key(base, &self.username), &data)
            .map_err(|e| invalid(&e))?;
        db.execute(
            "INSERT OR REPLACE INTO kikoeru_accounts (base,username,credentials) VALUES (?1,?2,?3)",
            params![base, self.username, encrypted],
        )
        .map_err(db_error)?;
        Ok(())
    }

    // Expiry is only a hint to preemptively renew. Identity is always verified
    // by the server, never derived from unverified JWT claims.
    fn expired(&self) -> bool {
        let mut parts = self.token.split('.');
        let data = parts.nth(1);
        if parts.next().is_none() || parts.next().is_some() {
            return false;
        }
        data.and_then(|s| URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).ok())
            .and_then(|s| serde_json::from_slice::<Value>(&s).ok())
            .and_then(|v| v["exp"].as_f64())
            .is_some_and(|exp| exp <= Utc::now().timestamp() as f64)
    }
}

#[cfg(test)]
pub(super) fn token_for(core: &Core, base: &str) -> Option<String> {
    Session::load(core, &*database(core).ok()?, base)
        .ok()
        .flatten()
        .map(|s| s.token)
}

pub(super) fn accounts(core: &Core) -> Result<Value, String> {
    let db = database(core)?;
    let mut rows = db
        .prepare("SELECT base,username FROM kikoeru_accounts ORDER BY rowid")
        .map_err(db_error)?;
    let mut result = vec![];
    let mut known = HashSet::new();
    let accounts = rows
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(db_error)?;
    for account in accounts {
        let (base, username) = account.map_err(db_error)?;
        let saved = Session::load(core, &db, &base)
            .ok()
            .flatten()
            .is_some_and(|s| !s.password.is_empty());
        result.push(json!({"serverUrl":base, "username":username, "hasSavedPassword":saved}));
        known.insert(base);
    }
    for root in library::remote_roots(&db)? {
        if root["type"] != "kikoeru" {
            continue;
        }
        if let Some(base) = root["path"].as_str() {
            if known.insert(base.to_owned()) {
                result.push(json!({"serverUrl":base,"username":"","hasSavedPassword":false}));
            }
        }
    }
    Ok(Value::Array(result))
}

fn network_error(e: reqwest::Error) -> String {
    offline(if e.is_timeout() {
        "Kikoeru 请求超时。"
    } else {
        "Kikoeru 请求失败，请检查网络连接。"
    })
}

fn status_error(code: u16) -> String {
    let message = format!("Kikoeru 请求失败：HTTP {code}");
    match code {
        401 | 403 => auth("Kikoeru 需要登录或访问令牌。"),
        408 | 429 | 500..=599 => offline(&message),
        _ => invalid(&message),
    }
}

pub(super) fn missing(err: &str) -> bool {
    err == status_error(404) || err == status_error(405)
}

fn requires_auth(err: &str) -> bool {
    err.starts_with("KIKOERU_ERROR:auth_required:")
}

async fn send(
    core: &Core,
    base: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
    probe: bool,
) -> Result<Response, String> {
    let mut url = format!("{base}{path}");
    let deadline = Instant::now()
        + Duration::from_secs(if probe {
            4
        } else if is_asmr(base) {
            25
        } else {
            10
        });
    let health = path == "/api/health";
    // Only catalog reads may redirect within this server's /api/ mount.
    let redirect = !probe
        && body.is_none()
        && !path.starts_with("/api/playlist/")
        && !path.starts_with("/api/syncer")
        && !matches!(path, "/api/auth/me" | "/api/config/admin");
    for _ in 0..=5 {
        if !api_resource(base, &url) {
            return Err(invalid("请求地址不在允许的 Kikoeru API 内。"));
        }
        let mut builder = match body {
            Some(data) => core.http.post(&url).json(data),
            None => core.http.get(&url),
        };
        if let Some(token) = token {
            builder = builder.bearer_auth(token);
        }
        let timeout = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| offline("Kikoeru 请求超时。"))?;
        let response = builder
            .timeout(timeout)
            .header("Cache-Control", "no-store")
            .header(
                "Accept",
                if health {
                    "text/plain, application/json"
                } else {
                    "application/json"
                },
            )
            .send()
            .await
            .map_err(network_error)?;
        let status = response.status().as_u16();
        if response.status().is_success() {
            return Ok(response);
        }
        if path == "/api/auth/me" && body.is_some() && matches!(status, 401 | 403 | 422) {
            return Err(auth("Kikoeru 用户名或密码错误，请重新输入。"));
        }
        if !redirect || !matches!(status, 301 | 302 | 303 | 307 | 308) {
            return Err(status_error(status));
        }
        url = response
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| response.url().join(v).ok())
            .ok_or_else(|| invalid("无效的 Kikoeru 重定向。"))?
            .into();
    }
    Err(invalid("Kikoeru 请求重定向次数过多。"))
}

async fn decode(mut response: Response) -> Result<Value, String> {
    const LIMIT: usize = 32 * 1024 * 1024;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if data.len() + chunk.len() > LIMIT {
            return Err(invalid("Kikoeru 数据超过单次读取上限。"));
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| invalid("Kikoeru 返回了无效 JSON。"))
}

async fn login(core: &Core, base: &str, name: &str, password: &str) -> Result<Session, String> {
    let payload = json!({"name":name,"password":password});
    let value =
        decode(send(core, base, "/api/auth/me", None, Some(&payload), false).await?).await?;
    let token = value["token"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 32_768
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._~-".contains(&c))
        })
        .ok_or_else(|| invalid("Kikoeru 登录响应中缺少有效的访问令牌。"))?;
    Ok(Session {
        username: name.into(),
        password: password.into(),
        token: token.into(),
    })
}

async fn verify_works(
    core: &Core,
    base: &str,
    token: Option<&str>,
    probe: bool,
) -> Result<(), String> {
    let path = if is_asmr(base) {
        "/api/works?page=1&pageSize=1&subtitle=0"
    } else {
        "/api/works?page=1&pageSize=1"
    };
    let value = decode(send(core, base, path, token, None, probe).await?).await?;
    catalog::verify_page(base, &value)
}

pub(super) fn identity(value: &Value, username: &str) -> bool {
    value["user"]["loggedIn"] == true && value["user"]["name"] == username
}

async fn mirror_verified(core: &Core, base: &str, saved: &Session) -> Result<bool, String> {
    match send(core, base, "/api/auth/me", Some(&saved.token), None, false).await {
        Ok(res) => Ok(identity(&decode(res).await?, &saved.username)),
        Err(e) if requires_auth(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

#[derive(Default)]
pub(super) struct Renewal {
    active: Weak<tokio::sync::OnceCell<Result<Session, String>>>,
    failed: Option<(Instant, String)>,
}

async fn renew(core: &Arc<Core>, base: &str, stale: Session) -> Result<Session, String> {
    renew_since(core, base, stale, Instant::now()).await
}

async fn renew_since(
    core: &Arc<Core>,
    base: &str,
    stale: Session,
    requested: Instant,
) -> Result<Session, String> {
    // Share failures as well as successes. A grid of covers opened offline
    // should incur one timeout, not one queued login attempt per thumbnail.
    let (key, pending) = {
        let mut digest = Sha256::new();
        for part in [base, &stale.username, &stale.token, &stale.password] {
            digest.update(part.len().to_be_bytes());
            digest.update(part.as_bytes());
        }
        let mut renewals = core
            .kikoeru
            .renewals
            .lock()
            .map_err(|_| invalid("登录状态不可用。"))?;
        // Readers can still be waiting for their blocking grant lookup when
        // the first renewal finishes. Only share failures with those readers,
        // never keep the session alive or delay a later explicit retry.
        renewals.retain(|_, slot| {
            slot.active.strong_count() != 0
                || slot
                    .failed
                    .as_ref()
                    .is_some_and(|(at, _)| at.elapsed() < Duration::from_secs(10))
        });
        let key = digest.finalize().into();
        let entry = renewals.entry(key).or_default();
        if let Some((at, error)) = &entry.failed {
            if requested <= *at {
                return Err(error.clone());
            }
        }
        let task = entry.active.upgrade().unwrap_or_default();
        entry.active = Arc::downgrade(&task);
        (key, task)
    };
    pending
        .get_or_init(|| async {
            let result = renew_once(core, base, stale).await;
            if let Err(e) = &result {
                if let Ok(mut slots) = core.kikoeru.renewals.lock() {
                    slots.entry(key).or_default().failed = Some((Instant::now(), e.clone()));
                }
            }
            result
        })
        .await
        .clone()
}

async fn renew_once(core: &Arc<Core>, base: &str, stale: Session) -> Result<Session, String> {
    // A concurrent read may already have renewed, or a manual login may
    // have replaced the account. Never use a different account for a retry.
    let latest = Session::read(core, base)
        .await?
        .filter(|s| s.username == stale.username)
        .ok_or_else(|| auth("账号已切换，请重新打开作品。"))?;
    if latest != stale {
        return Ok(latest);
    }
    if stale.password.is_empty() {
        return Err(auth("请在服务器设置中重新登录。"));
    }
    let session = login(core, base, &stale.username, &stale.password).await?;
    verify_works(core, base, Some(&session.token), false).await?;
    let base = base.to_owned();
    core.blocking(move |core| {
        let db = database(core)?;
        let latest = Session::load(core, &db, &base)?
            .filter(|s| s.username == stale.username)
            .ok_or_else(|| auth("账号已切换，请重新打开作品。"))?;
        if latest != stale {
            return Ok(latest);
        }
        session.save(core, &db, &base)?;
        Ok(session)
    })
    .await
}

async fn check_session(
    core: &Arc<Core>,
    root: Option<&Root>,
    saved: Option<&Session>,
) -> Result<(), String> {
    if let Some(root) = root {
        root.check_current(core).await?;
        if root.username.as_deref() != saved.map(|s| s.username.as_str()) {
            return Err(auth("账号已切换，请重新打开作品。"));
        }
    }
    Ok(())
}

async fn fresh(
    core: &Arc<Core>,
    base: &str,
    requested: Instant,
    root: Option<&Root>,
) -> Result<(Option<Session>, bool), String> {
    let saved = Session::read(core, base).await?;
    check_session(core, root, saved.as_ref()).await?;
    match saved {
        Some(s) if s.expired() && !s.password.is_empty() => {
            let renewed = renew_since(core, base, s, requested).await?;
            check_session(core, root, Some(&renewed)).await?;
            Ok((Some(renewed), true))
        }
        _ => Ok((saved, false)),
    }
}

// A read may renew once, either before sending an expired JWT or after an
// unexpected rejection. Never keep a password in the media gateway.
pub(crate) struct ReadRetry(Root, Instant, String);

#[cfg(test)]
pub(super) async fn read_access(
    core: &Arc<Core>,
    root: Root,
    scope: String,
    requested: Instant,
) -> Result<ReadAccess, String> {
    let base = root.base.clone();
    read_access_at(core, root, scope, requested, base).await
}

pub(super) async fn read_access_at(
    core: &Arc<Core>,
    root: Root,
    scope: String,
    requested: Instant,
    base: String,
) -> Result<ReadAccess, String> {
    let (saved, renewed) = fresh(core, &base, requested, Some(&root)).await?;
    let retry = saved
        .as_ref()
        .filter(|s| !renewed && !s.password.is_empty())
        .map(|_| ReadRetry(root, requested, base));
    Ok(ReadAccess {
        token: saved.map(|s| s.token),
        scope,
        retry,
    })
}

impl ReadRetry {
    pub(crate) async fn renew(self, core: &Arc<Core>, rejected: &str) -> Result<String, String> {
        let root = self.0;
        let check = root.clone();
        let base = self.2.clone();
        let current = core
            .blocking(move |core| {
                let db = database(core)?;
                check.check(&db)?;
                Session::load(core, &db, &base)?
                    .filter(|s| Some(&s.username) == check.username.as_ref())
                    .ok_or_else(|| auth("请重新登录。"))
            })
            .await?;
        // Another reader may already have refreshed this account.
        if current.token != rejected {
            return Ok(current.token);
        }
        let next = renew_since(core, &self.2, current, self.1).await?;
        root.check_current(core).await?;
        Ok(next.token)
    }
}

pub(super) async fn authenticated(
    core: &Arc<Core>,
    base: &str,
    root: Option<&Root>,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    let requested = Instant::now();
    let (saved, renewed) = fresh(core, base, requested, root).await?;
    let check = || check_session(core, root, saved.as_ref());
    let token = saved.as_ref().map(|s| s.token.as_str());
    let response = match send(core, base, path, token, body, false).await {
        // A write might have succeeded despite the response. Never replay it.
        Err(e) if !renewed && body.is_none() && requires_auth(&e) && saved.is_some() => {
            // Switching sources keeps the old credentials for later. A late
            // rejection must not trigger another login on that old route.
            check().await?;
            let renewed = renew_since(core, base, saved.clone().unwrap(), requested).await?;
            check().await?;
            send(core, base, path, Some(&renewed.token), None, false).await?
        }
        result => result?,
    };
    // Playlist writes can be empty. Native sync writes must acknowledge
    // success explicitly (a proxy may return its own 200 HTML login page).
    let result = if body.is_some() && !path.starts_with("/api/syncer") {
        Value::Null
    } else {
        decode(response).await?
    };
    check().await?;
    Ok(result)
}

// This endpoint can remove an entire directory. Use exactly the route that
// produced the confirmation. Never follow redirects or retry the mutation.
pub(super) async fn delete_work(
    core: &Arc<Core>,
    root: &Root,
    base: &str,
    number: u32,
    files: bool,
) -> Result<Value, String> {
    let url = format!("{base}/api/work/{number}?deleteFiles={files}");
    if is_asmr(base) || !api_resource(base, &url) {
        return Err(invalid("只能删除自建 Kikoeru 中的作品。"));
    }
    let (saved, _) = fresh(core, base, Instant::now(), Some(root)).await?;
    let mut request = core
        .http
        .delete(url)
        .timeout(Duration::from_secs(30))
        .header("Accept", "application/json");
    if let Some(session) = &saved {
        request = request.bearer_auth(&session.token);
    }
    check_session(core, Some(root), saved.as_ref()).await?;
    let uncertain = "未确认删除结果，请刷新 Kikoeru 并核对作品目录。播放器没有自动重试。";
    let response = request.send().await.map_err(|_| uncertain)?;
    match response.status().as_u16() {
        401 | 403 => return Err(auth("请使用有管理权限的账号删除作品。")),
        404 => return Err(invalid("未找到作品，请刷新资料库。")),
        200 => (),
        _ => return Err(uncertain.into()),
    }
    let result = decode(response).await.map_err(|_| uncertain)?;
    if result["success"] != true {
        return Err(uncertain.into());
    }
    Ok(result)
}

pub(super) async fn request(
    core: &Arc<Core>,
    root: &Root,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    request_with_endpoint(core, root, path, body)
        .await
        .map(|(data, _)| data)
}

pub(super) async fn request_with_endpoint(
    core: &Arc<Core>,
    root: &Root,
    path: &str,
    body: Option<&Value>,
) -> Result<(Value, String), String> {
    if is_asmr(&root.base) {
        return authenticated(core, &root.base, Some(root), path, body)
            .await
            .map(|v| (v, root.base.clone()));
    }
    let plan = routing::plan(core, root).await?;
    plan.run(
        core,
        body.is_none(),
        |base| async move {
            let data = authenticated(core, base, Some(root), path, body).await?;
            Ok((data, base.to_owned()))
        },
        |r| {
            r.as_ref()
                .is_err_and(|e: &String| e.starts_with("KIKOERU_ERROR:offline:"))
        },
    )
    .await
}

#[cfg(test)]
pub(super) async fn get_json(core: &Arc<Core>, base: &str, path: &str) -> Result<Value, String> {
    authenticated(core, base, None, path, None).await
}

// Inventory must see the original status and distinguish an empty response
// from JSON null. Never replay writes or follow redirects with a credential.
pub(crate) async fn inventory_response(
    core: &Arc<Core>,
    sources: &InventorySources,
    base: &str,
    path: &str,
) -> Result<Response, String> {
    let Some(root) = sources.0.iter().find(|r| r.base == base) else {
        return inventory_at(core, base, path, None).await;
    };
    // Re-evaluate the network route, never the identity, on search fallback.
    let plan = routing::plan(core, root).await?;
    plan.run(
        core,
        true,
        |address| inventory_at(core, address, path, Some(root)),
        |r| match r {
            Ok(reply) => matches!(reply.status().as_u16(), 408 | 429 | 502..=599),
            Err(e) => e.starts_with("KIKOERU_ERROR:offline:"),
        },
    )
    .await
}

async fn inventory_at(
    core: &Arc<Core>,
    base: &str,
    path: &str,
    root: Option<&Root>,
) -> Result<Response, String> {
    let url = format!("{base}{path}");
    if !api_resource(base, &url) {
        return Err(invalid("仓检地址不属于当前服务。"));
    }
    let requested = Instant::now();
    let (saved, renewed) = fresh(core, base, requested, root).await?;
    let get = |session: Option<&Session>| {
        let request = core
            .http
            .get(&url)
            .timeout(Duration::from_secs(10))
            .header("Accept", "application/json")
            .header("Cache-Control", "no-store");
        match session {
            Some(s) => request.bearer_auth(&s.token),
            None => request,
        }
        .send()
    };
    let response = get(saved.as_ref()).await.map_err(network_error)?;
    if !renewed && matches!(response.status().as_u16(), 401 | 403) {
        if let Some(stale) = saved {
            drop(response);
            check_session(core, root, Some(&stale)).await?;
            let session = renew_since(core, base, stale, requested).await?;
            check_session(core, root, Some(&session)).await?;
            return get(Some(&session)).await.map_err(network_error);
        }
    }
    Ok(response)
}

async fn probe(core: &Core, base: &str) -> Result<Value, String> {
    let start = Instant::now();
    let health = send(core, base, "/api/health", None, None, false).await;
    let health_ok = health.is_ok();
    let mut version = None;
    match health {
        Err(e) if requires_auth(&e) => (),
        Err(e) if !missing(&e) => return Err(e),
        _ => {
            // A successful health check remains authoritative when version is
            // missing or protected. Older servers only implement /api/version.
            let response = async {
                let value =
                    decode(send(core, base, "/api/version", None, None, false).await?).await?;
                clean(&value)
                    .or_else(|| clean(&value["version"]))
                    .or_else(|| clean(&value["version"]["current"]))
                    .or_else(|| clean(&value["current"]))
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("Kikoeru 版本响应格式无效。"))
            }
            .await;
            match response {
                Ok(s) => version = Some(s),
                Err(e) if !health_ok && !requires_auth(&e) => return Err(e),
                _ => (),
            }
        }
    }
    Ok(json!({"version":version, "online":true, "latencyMs":start.elapsed().as_millis() as u64}))
}

pub(super) async fn probes(core: &Core, force: bool) -> Vec<Value> {
    let requested = Instant::now();
    let mut cache = core.kikoeru.probes.lock().await;
    if let Some((when, results)) = cache.as_ref() {
        if *when >= requested || (!force && when.elapsed() < Duration::from_secs(30)) {
            return results.clone();
        }
    }
    let results = futures_util::future::join_all(MIRRORS.map(|base| async move {
        let start = Instant::now();
        let success = verify_works(core, base, None, true).await.is_ok();
        json!({"serverUrl":base,"status":if success {"online"} else {"offline"},
            "latencyMs":success.then(||start.elapsed().as_millis() as u64),"checkedAt":now()})
    }))
    .await;
    *cache = Some((Instant::now(), results.clone()));
    results
}

fn ranked(preferred: &str, results: &[Value]) -> Vec<String> {
    let mut candidates: Vec<_> = results
        .iter()
        .filter_map(|v| {
            let base = v["serverUrl"].as_str()?;
            let latency = v["latencyMs"].as_u64()?;
            (v["status"] == "online" && MIRRORS.contains(&base)).then_some((latency, base))
        })
        .collect();
    candidates.sort_by_key(|(latency, base)| (*latency, *base != preferred));
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .map(|(_, base)| base)
        .chain(std::iter::once(preferred))
        .filter(|base| seen.insert(*base))
        .map(str::to_owned)
        .collect()
}

async fn connection_candidates(
    core: &Arc<Core>,
    requested: String,
    automatic: bool,
    payload: &Value,
) -> Vec<String> {
    // A manual selection pins only this attempt. A failed login must not
    // disable automatic selection or try the credentials on other mirrors.
    if automatic && payload["manualAsmrNode"] != true {
        ranked(&requested, &probes(core, false).await)
    } else {
        vec![requested]
    }
}

async fn prepare(
    core: &Arc<Core>,
    p: &Value,
    base: &str,
    mirror: Option<&str>,
) -> Result<Option<Session>, String> {
    let manual = p.get("username").is_some() || p.get("password").is_some();
    if manual {
        let name = clean(&p["username"]).unwrap_or_default();
        let password = p["password"].as_str().unwrap_or_default();
        if name.is_empty()
            || name.encode_utf16().count() > 256
            || password.is_empty()
            || password.encode_utf16().count() > 4096
        {
            return Err(auth("请填写 Kikoeru 用户名和密码。"));
        }
        // Discover unavailable OS key storage before transmitting a password.
        let entry = key(base, name);
        core.blocking(move |core| core.seal(&entry, "").map_err(|e| invalid(&e)))
            .await?;
        let saved = login(core, base, name, password).await?;
        verify_works(core, base, Some(&saved.token), false).await?;
        return Ok(Some(saved));
    }
    if let Some(source) =
        mirror.filter(|source| *source != base && is_asmr(base) && is_asmr(source))
    {
        let borrowed = Session::read(core, source).await?;
        if let Some(mut saved) = borrowed {
            if !mirror_verified(core, base, &saved).await? {
                if saved.password.is_empty() {
                    return Err(auth("此 ASMR.ONE 节点需要重新登录。"));
                }
                saved = login(core, base, &saved.username, &saved.password).await?;
                if !mirror_verified(core, base, &saved).await? {
                    return Err(auth("ASMR.ONE 节点未能确认当前账号，请重新登录。"));
                }
            }
            verify_works(core, base, Some(&saved.token), false).await?;
            return Ok(Some(saved));
        }
    }
    let saved = Session::read(core, base).await?;
    match verify_works(core, base, saved.as_ref().map(|s| s.token.as_str()), false).await {
        Err(e) if requires_auth(&e) && saved.is_some() => {
            renew(core, base, saved.unwrap()).await?;
        }
        other => other?,
    }
    Ok(None)
}

pub(super) async fn connect(core: &Arc<Core>, p: &Value) -> Result<Value, String> {
    let requested = normalize(p["serverUrl"].as_str().unwrap_or_default())?;
    let explicit = match p.get("name") {
        Some(v)
            if !v.is_string()
                || v.as_str().unwrap_or_default().trim().encode_utf16().count() > 100 =>
        {
            return Err(invalid("Kikoeru 来源名称必须是 100 字符以内的字符串。"));
        }
        _ => clean(&p["name"]),
    };
    let id = p.get("rootId").map(positive).transpose()?;
    let target = requested.clone();
    let (prior, auto, mirror, revision) = core
        .blocking(move |core| {
            let requested = target;
            let db = database(core)?;
            let prior = id.map(|id| Root::from_db(&db, id)).transpose()?;
            let revision = connections::revision(&db, &requested)?;
            let auto = is_asmr(&requested) && core.setting("asmr.autoSelectLowestLatency") == true;
            let mirror = if is_asmr(&requested) {
                library::remote_roots(&db)?
                    .into_iter()
                    .find_map(|r| {
                        if r["status"] == "removed" || r["type"] != "kikoeru" {
                            return None;
                        }
                        r["path"]
                            .as_str()
                            .filter(|s| is_asmr(s))
                            .map(str::to_string)
                    })
                    .or_else(|| auto.then(|| requested.clone()))
            } else {
                None
            };
            Ok((prior, auto, mirror, revision))
        })
        .await?;
    let candidates = connection_candidates(core, requested, auto, p).await;
    let mut failure = offline("Kikoeru 服务当前不可达。");
    for base in candidates {
        let attempt = async {
            let result = probe(core, &base).await?;
            let prepared = prepare(core, p, &base, mirror.as_deref()).await?;
            Ok::<_, String>((result, prepared))
        }
        .await;
        let (result, prepared) = match attempt {
            Err(e) if e.starts_with("KIKOERU_ERROR:offline:") => {
                failure = e;
                continue;
            }
            other => other?,
        };
        let url = Url::parse(&base).map_err(|_| invalid("服务地址无效。"))?;
        let name = explicit
            .unwrap_or(&url[url::Position::BeforeHost..url::Position::AfterPort])
            .to_owned();
        let switch_source = p["switchSource"] == true;
        return core
            .blocking(move |core| {
                let db = database(core)?;
                let tx = db.unchecked_transaction().map_err(db_error)?;
                if let Some(old) = &prior {
                    old.check(&tx)?;
                }
                if !is_asmr(&base) && connections::revision(&tx, &base)? != revision {
                    return Err(invalid("该连接已移除，请重新连接。"));
                }
                let restored =
                    !is_asmr(&base) && connections::restore(&tx, &base, prepared.as_ref())?;
                let root = match &prior {
                    Some(old)
                        if !restored
                            && is_asmr(&old.base) == is_asmr(&base)
                            && (is_asmr(&base) || !switch_source) =>
                    {
                        library::update_remote(&tx, old.id, &base)?
                    }
                    _ => library::upsert_remote(&tx, &base, &name, is_asmr(&base))?,
                };
                if let Some(account) = prepared {
                    account.save(core, &tx, &base)?;
                }
                tx.commit().map_err(db_error)?;
                Ok(json!({"root":root,"probe":result}))
            })
            .await;
    }
    Err(failure)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_http_accounts_cannot_supply_a_token_for_renewal_or_media() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let base = "http://library.example.org";
        Session {
            username: "reader".into(),
            token: "old".into(),
            password: "fixture".into(),
        }
        .save(&core, &database(&core).unwrap(), base)
        .unwrap();
        assert!(fresh(&core, base, Instant::now(), None)
            .await
            .is_err_and(|e| e.contains("HTTPS")));
        assert!(token_for(&core, base).is_none());
    }

    #[tokio::test]
    async fn expired_sessions_share_offline_failure_while_local_scope_uses_no_keychain() {
        use super::super::tests::Site;
        use axum::{http::StatusCode, response::IntoResponse};
        let site = Site::new(|_| StatusCode::BAD_GATEWAY.into_response()).await;
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let root = {
            let db = database(&core).unwrap();
            let row = library::upsert_remote(&db, &site.base, "local", false).unwrap();
            Session {
                username: "reader".into(),
                token: "header.eyJleHAiOjF9.signature".into(),
                password: "mock".into(),
            }
            .save(&core, &db, &site.base)
            .unwrap();
            Root::from_db(&db, row["id"].as_u64().unwrap()).unwrap()
        };
        catalog::page(&core, &root, json!({"works":[{"id":10}]}), 1, 50).unwrap();
        let url = format!("{}/api/cover/10", site.base);
        let scope = resource_scope(&core, &url, None).unwrap();
        assert!(site.calls().is_empty());
        let failures =
            futures_util::future::join_all((0..16).map(|_| authorize(&core, &url, None))).await;
        assert!(failures.iter().all(|v| v
            .as_ref()
            .is_err_and(|e| e.starts_with("KIKOERU_ERROR:offline:"))));
        assert_eq!(site.calls().len(), 1);
        assert!(authorize(&core, &url, None).await.is_err());
        assert_eq!(site.calls().len(), 2, "a new request must be able to retry");
        drop(core);
        let locked = Core::with_key_source(temp.path().into(), || {
            panic!("local grant lookup opened the keychain")
        })
        .unwrap();
        assert_eq!(resource_scope(&locked, &url, None).unwrap(), scope);
    }

    #[tokio::test]
    async fn media_retries_share_one_login_and_stop_after_preemptive_renewal_or_account_change() {
        use super::super::tests::Site;
        use axum::{response::IntoResponse, Json};
        let site = Site::new(|req| match req.path.as_str() {
            "/api/auth/me" => Json(json!({"token":"current"})).into_response(),
            _ => Json(json!({"works":[]})).into_response(),
        })
        .await;
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let row =
            library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false).unwrap();
        let save = |username: &str, token: &str| {
            Session {
                username: username.into(),
                token: token.into(),
                password: "demo".into(),
            }
            .save(&core, &database(&core).unwrap(), &site.base)
            .unwrap();
        };
        save("Alice", "rejected");
        let root = Root::from_db(&database(&core).unwrap(), row["id"].as_u64().unwrap()).unwrap();
        let access = || read_access(&core, root.clone(), root.scope(), Instant::now());
        let mut retries = Vec::new();
        for _ in 0..4 {
            retries.push(access().await.unwrap().retry.unwrap());
        }
        let count = || {
            site.calls()
                .iter()
                .filter(|call| call.path == "/api/auth/me")
                .count()
        };
        let (first, second) = tokio::join!(
            retries.pop().unwrap().renew(&core, "rejected"),
            retries.pop().unwrap().renew(&core, "rejected")
        );
        assert_eq!(first.unwrap(), "current");
        assert_eq!(second.unwrap(), "current");
        assert_eq!(
            retries
                .pop()
                .unwrap()
                .renew(&core, "rejected")
                .await
                .unwrap(),
            "current"
        );
        assert_eq!(count(), 1);
        save("Alice", "header.eyJleHAiOjF9.signature");
        let refreshed = access().await.unwrap();
        assert_eq!(refreshed.token.as_deref(), Some("current"));
        assert!(refreshed.retry.is_none());
        save("Bob", "other");
        assert!(retries
            .pop()
            .unwrap()
            .renew(&core, "rejected")
            .await
            .is_err());
        assert_eq!(count(), 2);
        // A pending read for Alice must not renew Bob's expired session.
        save("Bob", "header.eyJleHAiOjF9.signature");
        assert!(access().await.is_err());
        assert_eq!(count(), 2);
    }

    #[tokio::test]
    async fn manual_switch_wins_over_in_flight_renewal() {
        use super::super::tests::Site;
        use axum::{response::IntoResponse, Json};
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let other = core.clone();
        let site = Site::new(move |req| {
            if req.path == "/api/auth/me" {
                let db = database(&other).unwrap();
                let base: String = db
                    .query_row("SELECT base FROM kikoeru_accounts LIMIT 1", [], |r| {
                        r.get(0)
                    })
                    .unwrap();
                Session {
                    username: "Bob".into(),
                    token: "new-manual".into(),
                    password: "mock".into(),
                }
                .save(&other, &db, &base)
                .unwrap();
                Json(json!({"token":"renewed-old"})).into_response()
            } else {
                Json(json!({"works":[]})).into_response()
            }
        })
        .await;
        let old = Session {
            username: "Alice".into(),
            token: "old".into(),
            password: "mock".into(),
        };
        old.save(&core, &database(&core).unwrap(), &site.base)
            .unwrap();
        assert!(renew(&core, &site.base, old).await.is_err());
        assert_eq!(token_for(&core, &site.base).as_deref(), Some("new-manual"));
    }

    #[tokio::test]
    async fn manual_node_does_not_fall_back_to_a_faster_mirror() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let preferred = MIRRORS[0];
        let fast = MIRRORS[1];
        *core.kikoeru.probes.lock().await = Some((
            Instant::now(),
            vec![json!({"status":"online", "serverUrl":fast, "latencyMs":1})],
        ));
        let manual = json!({"manualAsmrNode":true, "username":"listener"});
        assert_eq!(
            connection_candidates(&core, preferred.into(), true, &manual).await,
            [preferred]
        );
        assert_eq!(
            connection_candidates(&core, preferred.into(), true, &json!({})).await,
            [fast, preferred]
        );
        assert_eq!(
            connection_candidates(&core, preferred.into(), false, &json!({})).await,
            [preferred]
        );
    }

    #[test]
    fn latency_order_ignores_invalid_nodes_and_uses_preferred_only_to_break_ties() {
        let results = [
            json!({"status":"online","serverUrl":MIRRORS[0],"latencyMs":30}),
            json!({"status":"online","serverUrl":MIRRORS[1],"latencyMs":5}),
            json!({"status":"online","serverUrl":MIRRORS[2],"latencyMs":30}),
            json!({"status":"offline","serverUrl":MIRRORS[3],"latencyMs":1}),
            json!({"status":"online","serverUrl":"https://example.invalid","latencyMs":1}),
        ];
        assert_eq!(
            ranked(MIRRORS[2], &results),
            [MIRRORS[1], MIRRORS[2], MIRRORS[0]]
        );
        assert_eq!(ranked(MIRRORS[2], &[]), [MIRRORS[2]]);
        assert!(!identity(
            &json!({"user":{"loggedIn":false,"name":"Alice"}}),
            "Alice"
        ));
        assert!(!identity(
            &json!({"user":{"loggedIn":true,"name":"Bob"}}),
            "Alice"
        ));
    }

    #[tokio::test]
    async fn mirror_switch_preserves_verified_work_scope_without_borrowing_other_origin_tokens() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let switch = |base: &str, name: &str, token: &str| {
            let db = database(&core).unwrap();
            let summary = library::upsert_remote(&db, base, "ASMR", true).unwrap();
            Session {
                username: name.into(),
                token: token.into(),
                password: "test".into(),
            }
            .save(&core, &db, base)
            .unwrap();
            Root::from_db(&db, summary["id"].as_u64().unwrap()).unwrap()
        };
        let active = switch(MIRRORS[0], "Alice", "test-first");
        let cdn = "https://raw.kiko-play-niptan.one/cover/43.jpg";
        let page = catalog::page(
            &core,
            &active,
            json!({"works":[
                {"id":42,"source_id":"RJ00000042","has_subtitle":true,"duration":10.5},
                {"id":43,"mainCoverUrl":cdn}
            ]}),
            1,
            50,
        )
        .unwrap();
        assert_eq!(page["items"][0]["rjCode"], "RJ00000042");
        assert_eq!(page["items"][0]["metadataJson"]["totalDurationMs"], 10_500);
        assert_eq!(page["items"][0]["hasSubtitles"], true);
        let cover = |index: usize| format!("{}/api/cover/42.jpg?type=main", MIRRORS[index]);
        let id = active.work_key("42");
        let (first, scope) = authorize(&core, &cover(0), Some(&id)).await.unwrap();
        assert_eq!(first.as_deref(), Some("test-first"));
        assert!(authorize(&core, &cover(1), Some(&id)).await.is_err());
        let cdn_access = authorize_read(&core, cdn, None, Some(&scope))
            .await
            .unwrap();
        assert!(cdn_access.token.is_none() && cdn_access.retry.is_none());

        let next = switch(MIRRORS[1], "Alice", "test-second");
        assert_eq!(next.id, active.id);
        assert_eq!(next.scope(), scope);
        assert_eq!(
            authorize(&core, &cover(1), Some(&id))
                .await
                .unwrap()
                .0
                .as_deref(),
            Some("test-second")
        );
        assert!(authorize(&core, &cover(0), None).await.is_err());
        assert!(authorize(&core, &format!("{}&x=1", cover(1)), None)
            .await
            .is_err());

        let bob = switch(MIRRORS[1], "Bob", "test-third");
        assert_ne!(bob.scope(), scope);
        assert!(authorize(&core, &cover(1), None).await.is_err());
        assert!(authorize(&core, cdn, None).await.is_err());
    }
}

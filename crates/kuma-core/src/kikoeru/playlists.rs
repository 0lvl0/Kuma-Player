//! ASMR.ONE directory and playlist editing. Only the membership endpoint
//! identifies a user's writable playlists. Liked playlists are read-only.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    username: String,
    synced_at: Option<String>,
    playlists: Vec<Summary>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    name: String,
    description: Option<String>,
    work_count: u64,
    owned: bool,
    liked: bool,
}

fn read_cached(core: &Core, key: &str, username: &str) -> Option<Snapshot> {
    let value = core.setting(key);
    value.get("syncedAt")?;
    serde_json::from_value::<Snapshot>(value)
        .ok()
        .filter(|snapshot| snapshot.username == username)
}

fn malformed() -> String {
    invalid("ASMR.ONE 播放列表响应格式无效。")
}

fn pagination(value: &Value, expected: u64, limit: u64) -> Result<(u64, u64), String> {
    let p = &value["pagination"];
    let page = p.get("page").map(positive).transpose()?;
    let current = p.get("currentPage").map(positive).transpose()?;
    if page.or(current) != Some(expected) || current.is_some_and(|n| n != expected) {
        return Err(invalid("ASMR.ONE 播放列表分页未前进，请重试。"));
    }
    let size = positive(&p["pageSize"])?;
    let total = integer(&p["totalCount"]).ok_or_else(malformed)?;
    if size > limit {
        return Err(malformed());
    }
    Ok((size, total))
}

fn display_name(v: &Value) -> Result<&str, String> {
    match v
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 512)
        .ok_or_else(malformed)?
    {
        "__SYS_PLAYLIST_LIKED" => Ok("我喜欢的"),
        "__SYS_PLAYLIST_MARKED" => Ok("我标记的"),
        name => Ok(name),
    }
}

fn playlist_id(v: &Value) -> Result<&str, String> {
    let id = v.as_str().ok_or_else(malformed)?;
    if identifier(v)? != id {
        return Err(malformed());
    }
    Ok(id)
}

fn membership(row: &Value) -> Result<Value, String> {
    let name = display_name(&row["name"])?;
    let amount = if row["works_count"].is_null() {
        None
    } else {
        Some(count(&row["works_count"]).ok_or_else(malformed)?)
    };
    let exist = &row["exist"];
    let included = if exist == true || exist == 1 || exist == "1" {
        true
    } else if exist == false || exist == 0 || exist == "0" {
        false
    } else {
        return Err(malformed());
    };
    Ok(json!({"id":row["id"],"name":name,"workCount":amount,"included":included}))
}

async fn rows(
    core: &Arc<Core>,
    root: &Root,
    filter: &str,
    work_id: Option<u64>,
) -> Result<Vec<Value>, String> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    let mut expected = None;
    for page in 1..=100 {
        let path=match work_id {
            Some(work_id)=>format!("/api/playlist/get-work-exist-status-in-my-playlists?page={page}&pageSize=96&workID={work_id}&version=2"),
            None=>format!("/api/playlist/get-playlists?page={page}&pageSize=96&filterBy={filter}"),
        };
        let mut value = session::request(core, root, &path, None).await?;
        let (size, total) = pagination(&value, page, 96)?;
        if total > 9600 || expected.is_some_and(|prev| prev != (size, total)) {
            return Err(invalid(
                "同步期间 ASMR.ONE 播放列表发生变化或数量超限，请重新同步。",
            ));
        }
        expected = Some((size, total));
        let items = value["playlists"].as_array_mut().ok_or_else(malformed)?;
        if items.len() as u64 != size.min(total.saturating_sub(result.len() as u64)) {
            return Err(invalid("ASMR.ONE 播放列表分页不完整，请重试。"));
        }
        for item in items {
            let id = identifier(&item["id"])?;
            if item["id"].as_str().is_some_and(|original| original != id) || !seen.insert(id) {
                return Err(invalid("ASMR.ONE 播放列表分页重复或缺失，请重试。"));
            }
            result.push(if work_id.is_some() {
                membership(item)?
            } else {
                item.take()
            });
        }
        if result.len() as u64 == total {
            return Ok(result);
        }
    }
    Err(invalid("ASMR.ONE 播放列表数量超过本次同步上限。"))
}

async fn directory(core: &Arc<Core>, root: &Root) -> Result<Vec<Summary>, String> {
    let mut indexes: HashMap<String, usize> = HashMap::new();
    let mut result: Vec<Summary> = Vec::new();
    for filter in ["owned", "liked"] {
        for item in rows(core, root, filter, None).await? {
            let id = identifier(&item["id"])?;
            let name = display_name(&item["name"])?.to_owned();
            let work_count = count(&item["works_count"]).ok_or_else(malformed)?;
            let raw = &item["description"];
            if !raw.is_null()
                && !raw
                    .as_str()
                    .is_some_and(|s| s.encode_utf16().count() <= 20_000)
            {
                return Err(malformed());
            }
            let description = clean(raw).map(str::to_owned);
            if let Some(&index) = indexes.get(&id) {
                let list = &mut result[index];
                list.liked = true;
                list.name = name;
                list.work_count = work_count;
                if description.is_some() {
                    list.description = description;
                }
            } else {
                indexes.insert(id.clone(), result.len());
                result.push(Summary {
                    id,
                    name,
                    description,
                    work_count,
                    owned: filter == "owned",
                    liked: filter == "liked",
                });
            }
        }
    }
    Ok(result)
}

fn sync_version(core: &Core, key: &str) -> Result<Arc<AsyncMutex<u64>>, String> {
    let mut versions = core
        .kikoeru
        .sync_versions
        .lock()
        .map_err(|_| invalid("同步状态不可用。"))?;
    Ok(versions.entry(key.to_owned()).or_default().clone())
}

async fn authenticate(core: &Arc<Core>, root: &Root, username: &str) -> Result<(), String> {
    let user = session::request(core, root, "/api/auth/me", None).await?;
    if !session::identity(&user, username) {
        return Err(auth("请重新登录 ASMR.ONE 账号后同步播放列表。"));
    }
    Ok(())
}

fn find_row<'a>(rows: &'a [Value], id: &str) -> Option<&'a Value> {
    rows.iter()
        .find(|item| identifier(&item["id"]).as_deref() == Ok(id))
}

async fn edit(
    core: &Arc<Core>,
    root: &Root,
    key: &str,
    username: &str,
    work: u64,
    id: &str,
    included: bool,
) -> Result<Value, String> {
    // The membership API can omit works_count. A directory sync must not
    // publish the post-edit count between the POST and our local +/-1, or
    // the same change would be counted twice. Keep other accounts independent.
    let mut version = sync_version(core, key)?.lock_owned().await;
    let mut choices = rows(core, root, "", Some(work)).await?;
    let row =
        find_row(&choices, id).ok_or_else(|| invalid("该播放列表已删除或无法编辑，请刷新。"))?;
    let changed = row["included"] != included;
    if changed {
        // Keep the original numeric or string playlist ID for the POST.
        let body = json!({"id":row["id"],"works":[work]});
        let path = if included {
            "/api/playlist/add-works-to-playlist"
        } else {
            "/api/playlist/remove-works-from-playlist"
        };
        session::request(core, root, path, Some(&body)).await?;
        choices = rows(core, root, "", Some(work)).await?;
    }
    let confirmed = find_row(&choices, id)
        .filter(|r| r["included"] == included)
        .ok_or_else(|| invalid("ASMR.ONE 尚未确认修改，请刷新后检查。"))?;

    // An older full sync must not overwrite a newer confirmed edit.
    let count = confirmed["workCount"].as_u64();
    let (root, key, username, id) = (
        root.clone(),
        key.to_owned(),
        username.to_owned(),
        id.to_owned(),
    );
    core.blocking(move |core| {
        *version += 1;
        let db = database(core)?;
        root.check(&db)?;
        if let Some(mut snapshot) = read_cached(core, &key, &username) {
            if let Some(list) = snapshot
                .playlists
                .iter_mut()
                .find(|item| item.owned && item.id == id)
            {
                list.work_count = count.unwrap_or_else(|| match (changed, included) {
                    (false, _) => list.work_count,
                    (true, true) => list.work_count.saturating_add(1),
                    (true, false) => list.work_count.saturating_sub(1),
                });
                core.set_setting(&key, &json!(snapshot))?;
            }
        }
        Ok(Value::Array(choices))
    })
    .await
}

pub(super) async fn dispatch(core: &Arc<Core>, channel: &str, p: &Value) -> Result<Value, String> {
    let id = positive(&p["rootId"])?;
    let root = core
        .blocking(move |core| Root::from_db(&*database(core)?, id))
        .await?;
    if !is_asmr(&root.base) {
        return Err(invalid("请先连接 ASMR.ONE 再同步播放列表。"));
    }
    run(core, &root, channel, p).await
}

async fn run(core: &Arc<Core>, root: &Root, channel: &str, p: &Value) -> Result<Value, String> {
    let username = clean(&p["username"])
        .filter(|s| s.encode_utf16().count() <= 256)
        .ok_or_else(|| invalid("ASMR.ONE 播放列表参数无效。"))?;
    if root.username.as_deref() != Some(username) {
        return Err(auth("请先登录当前 ASMR.ONE 账号。"));
    }
    let key = format!("asmr.playlists.v1:{}", component(username));
    match channel {
        "asmrPlaylists:get" => {
            let (username, root) = (username.to_owned(), root.clone());
            core.blocking(move |core| {
                let db = database(core)?;
                root.check(&db)?;
                let snapshot = read_cached(core, &key, &username).unwrap_or_else(|| Snapshot {
                    username,
                    synced_at: None,
                    playlists: vec![],
                });
                Ok(json!(snapshot))
            })
            .await
        }
        "asmrPlaylists:sync" => {
            let version = sync_version(core, &key)?;
            let requested = {
                let mut current = version.lock().await;
                *current += 1;
                *current
            };
            // A slow directory read must never block a newer edit.
            authenticate(core, root, username).await?;
            let playlists = directory(core, root).await?;
            let (username, root) = (username.to_owned(), root.clone());
            let current = version.lock_owned().await;
            core.blocking(move |core| {
                if *current != requested {
                    return Err(invalid("已有更新的播放列表同步请求，请等待完成。"));
                }
                let db = database(core)?;
                root.check(&db)?;
                let snapshot = json!(Snapshot {
                    username,
                    playlists,
                    synced_at: Some(now())
                });
                core.set_setting(&key, &snapshot)?;
                Ok(snapshot)
            })
            .await
        }
        "asmrPlaylists:works" => {
            let id = playlist_id(&p["playlistId"])?;
            let page = page_param(p, "page", 1, 100_000)?;
            let size = page_param(p, "pageSize", 48, 96)?;
            authenticate(core, root, username).await?;
            let path =
                format!("/api/playlist/get-playlist-works?id={id}&page={page}&pageSize={size}");
            let mut value = session::request(core, root, &path, None).await?;
            pagination(&value, page, 100)?;
            if value["works"]
                .as_array()
                .is_none_or(|items| items.len() > 100)
            {
                return Err(malformed());
            }
            value["pagination"]["currentPage"] = json!(page);
            let root = root.clone();
            core.blocking(move |core| catalog::page(core, &root, value, page, size))
                .await
        }
        "asmrPlaylists:memberships" => {
            let work = positive(&p["workId"])?;
            authenticate(core, root, username).await?;
            Ok(Value::Array(rows(core, root, "", Some(work)).await?))
        }
        "asmrPlaylists:setMembership" => {
            let work = positive(&p["workId"])?;
            let id = playlist_id(&p["playlistId"])?;
            let included = p["included"]
                .as_bool()
                .ok_or_else(|| invalid("ASMR.ONE 播放列表修改参数无效。"))?;
            authenticate(core, root, username).await?;
            edit(core, root, &key, username, work, id, included).await
        }
        _ => Err(invalid("不支持的播放列表操作。")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::Site;
    use super::*;
    use axum::{
        http::{Method, StatusCode},
        response::IntoResponse,
        Json,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn missing_or_conflicting_page_and_malformed_choices_are_rejected() {
        for page in [
            json!({}),
            json!({"page":1,"currentPage":2}),
            json!({"page":0}),
            json!({"page":"1"}),
            json!({"page":null,"currentPage":1}),
        ] {
            let mut value = json!({"pagination":page});
            value["pagination"]["pageSize"] = json!(1);
            value["pagination"]["totalCount"] = json!(2);
            assert!(pagination(&value, 1, 96).is_err());
        }
        assert!(membership(&json!({"id":7,"name":"通勤","exist":"false"})).is_err());
        assert!(playlist_id(&json!("../test")).is_err());
    }

    #[tokio::test]
    async fn opening_the_directory_during_a_background_add_does_not_count_it_twice() {
        let added = AtomicBool::new(false);
        let confirming = Arc::new(tokio::sync::Notify::new());
        let signal = confirming.clone();
        let site = Site::new(move |req| match req.path.as_str() {
            "/api/health" => "OK".into_response(),
            "/api/auth/me" if req.method == Method::POST => Json(json!({"token":"test"})).into_response(),
            "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
            "/api/auth/me" => Json(json!({"user":{"loggedIn":true,"name":"Alice"}})).into_response(),
            "/api/playlist/add-works-to-playlist" => {
                assert!(!added.swap(true, Ordering::SeqCst));
                StatusCode::NO_CONTENT.into_response()
            }
            path if path.starts_with("/api/playlist/get-work-exist-status-in-my-playlists?") => {
                let included = added.load(Ordering::SeqCst);
                // Membership can omit works_count even when the directory has it.
                let rows = json!({
                    "playlists":[{"id":72,"name":"通勤","exist":included}],
                    "pagination":{"page":1,"pageSize":96,"totalCount":1}
                });
                if !included {
                    return Json(rows).into_response();
                }
                let signal = signal.clone();
                axum::body::Body::from_stream(futures_util::stream::once(async move {
                    signal.notify_one();
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    Ok::<_, std::convert::Infallible>(rows.to_string())
                }))
                .into_response()
            }
            path if path.ends_with("filterBy=owned") => Json(json!({
                "playlists":[{"id":72,"name":"通勤","works_count":u8::from(added.load(Ordering::SeqCst))}],
                "pagination":{"page":1,"pageSize":96,"totalCount":1}
            })).into_response(),
            path if path.ends_with("filterBy=liked") => Json(json!({
                "playlists":[], "pagination":{"page":1,"pageSize":96,"totalCount":0}
            })).into_response(),
            _ => StatusCode::NOT_FOUND.into_response(),
        })
        .await;
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let result = core
            .dispatch(
                "kikoeru:connect",
                json!({
                    "serverUrl":site.base,"username":"Alice","password":"fake"
                }),
            )
            .await
            .unwrap();
        let id = result["root"]["id"].as_u64().unwrap();
        let root = Root::from_db(&database(&core).unwrap(), id).unwrap();
        let args =
            json!({"rootId":id,"username":"Alice","playlistId":"72","workId":42,"included":true});
        let (edited, synced) = tokio::join!(
            run(&core, &root, "asmrPlaylists:setMembership", &args),
            async {
                tokio::time::timeout(Duration::from_secs(5), confirming.notified())
                    .await
                    .unwrap();
                run(&core, &root, "asmrPlaylists:sync", &args).await
            }
        );
        assert_eq!(edited.unwrap()[0]["included"], true);
        let directory = synced.unwrap();
        assert_eq!(directory["playlists"][0]["workCount"], 1);
        assert_eq!(
            run(&core, &root, "asmrPlaylists:get", &args).await.unwrap(),
            directory
        );
    }

    #[tokio::test]
    async fn pagination_membership_confirmation_and_last_good_snapshot() {
        let member = Arc::new(AtomicBool::new(false));
        let changed = member.clone();
        let invalid_page = Arc::new(AtomicBool::new(false));
        let duplicate = invalid_page.clone();
        let site=Site::new(move |call|{
            let is_member=changed.load(Ordering::SeqCst);
            match call.path.as_str() {
                "/api/health"=>"OK".into_response(),
                "/api/version"=>Json(json!("test")).into_response(),
                "/api/auth/me" if call.method==Method::POST=>Json(json!({"token":"asmr-test"})).into_response(),
                _ if call.token!="Bearer asmr-test"=>StatusCode::UNAUTHORIZED.into_response(),
                "/api/works?page=1&pageSize=1"=>Json(json!({"works":[]})).into_response(),
                "/api/auth/me"=>Json(json!({"user":{"name":"Alice","loggedIn":true}})).into_response(),
                "/api/playlist/get-playlists?page=1&pageSize=96&filterBy=owned" =>Json(json!({
                    "playlists":[{"id":72,"name":"通勤","description":" 音乐 ","works_count":"1"}],
                    "pagination":{"page":1,"pageSize":1,"totalCount":2}
                })).into_response(),
                "/api/playlist/get-playlists?page=2&pageSize=96&filterBy=owned" =>Json(json!({
                    "playlists":[{"id":if duplicate.load(Ordering::SeqCst){72}else{73},"name":"__SYS_PLAYLIST_MARKED","works_count":0}],
                    "pagination":{"currentPage":2,"pageSize":1,"totalCount":2}
                })).into_response(),
                "/api/playlist/get-playlists?page=1&pageSize=96&filterBy=liked" =>Json(json!({
                    "playlists":[{"id":"72","name":"通勤","works_count":1},{"id":"public","name":"公开","works_count":9}],
                    "pagination":{"currentPage":1,"pageSize":96,"totalCount":2}
                })).into_response(),
                "/api/playlist/get-work-exist-status-in-my-playlists?page=1&pageSize=96&workID=42&version=2" => Json(json!({
                    "playlists":[{"id":72,"name":"通勤","exist":if is_member {1} else {0}}],
                    "pagination":{"page":1,"pageSize":1,"totalCount":2}
                })).into_response(),
                "/api/playlist/get-work-exist-status-in-my-playlists?page=2&pageSize=96&workID=42&version=2" => Json(json!({
                    "playlists":[{"id":"73","name":"__SYS_PLAYLIST_MARKED","exist":"0","works_count":0}],
                    "pagination":{"page":2,"pageSize":1,"totalCount":2}
                })).into_response(),
                "/api/playlist/add-works-to-playlist" | "/api/playlist/remove-works-from-playlist"
                    if call.method==Method::POST && call.body==json!({"id":72,"works":[42]})=>{
                        changed.store(call.path.contains("/add-"),Ordering::SeqCst);
                        StatusCode::NO_CONTENT.into_response()
                    },
                "/api/playlist/get-playlist-works?id=72&page=2&pageSize=48"=>Json(json!({
                    "works":[{"id":42,"title":"测试作品"}],
                    "pagination":{"page":2,"pageSize":48,"totalCount":49}
                })).into_response(),
                _=>StatusCode::NOT_FOUND.into_response(),
            }
        }).await;
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let result = core
            .dispatch(
                "kikoeru:connect",
                json!({"serverUrl":site.base,"username":"Alice","password":"fake"}),
            )
            .await
            .unwrap();
        let id = result["root"]["id"].as_u64().unwrap();
        // Exercise the authenticated protocol with a loopback stand-in. The
        // public dispatcher separately enforces official-only roots.
        let root = Root::from_db(&database(&core).unwrap(), id).unwrap();
        let mut args = json!({"rootId":id,"username":"Alice","playlistId":"72","workId":42,"included":true,"page":2});
        let saved = run(&core, &root, "asmrPlaylists:sync", &args)
            .await
            .unwrap();
        assert_eq!(
            saved["playlists"],
            json!([
                {"id":"72","name":"通勤","owned":true,"liked":true,"workCount":1,"description":"音乐"},
                {"id":"73","name":"我标记的","owned":true,"liked":false,"workCount":0,"description":null},
                {"id":"public","name":"公开","owned":false,"liked":true,"workCount":9,"description":null}
            ])
        );
        let works = run(&core, &root, "asmrPlaylists:works", &args)
            .await
            .unwrap();
        assert_eq!(works["totalPages"], 2);
        assert_eq!(works["items"][0]["id"], format!("kikoeru:root-{id}:42"));
        let choices = run(&core, &root, "asmrPlaylists:memberships", &args)
            .await
            .unwrap();
        assert_eq!(choices[1]["name"], "我标记的");
        let before = site.calls().len();
        args["playlistId"] = json!("bad?foo");
        assert!(run(&core, &root, "asmrPlaylists:setMembership", &args)
            .await
            .is_err());
        assert_eq!(site.calls().len(), before);
        args["playlistId"] = json!("public");
        assert!(run(&core, &root, "asmrPlaylists:setMembership", &args)
            .await
            .unwrap_err()
            .contains("无法编辑"));
        args["playlistId"] = json!("72");
        for included in [true, true, false] {
            args["included"] = json!(included);
            let rows = run(&core, &root, "asmrPlaylists:setMembership", &args)
                .await
                .unwrap();
            assert_eq!(rows[0]["included"], included);
            assert_eq!(member.load(Ordering::SeqCst), included);
            let cache = run(&core, &root, "asmrPlaylists:get", &args).await.unwrap();
            assert_eq!(
                cache["playlists"][0]["workCount"],
                if included { 2 } else { 1 }
            );
        }
        assert_eq!(
            site.calls()
                .iter()
                .filter(|c| c.method == Method::POST && c.path.starts_with("/api/playlist/"))
                .count(),
            2
        );
        invalid_page.store(true, Ordering::SeqCst);
        assert!(run(&core, &root, "asmrPlaylists:sync", &args)
            .await
            .is_err());
        assert_eq!(
            saved,
            run(&core, &root, "asmrPlaylists:get", &args).await.unwrap()
        );
    }
}

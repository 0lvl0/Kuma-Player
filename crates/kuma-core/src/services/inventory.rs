//! Compare the downloader with the user's self-hosted libraries without switching
//! the playback library. Missing data is not evidence of a missing work.
use super::{nas, read_bytes, Profile, MAX_JSON};
use crate::{kikoeru, library, Core};
use futures_util::future::join_all;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use url::Url;

pub(super) async fn lookup(
    core: &Arc<Core>,
    id: &str,
    profile: Option<&Profile>,
    target: Option<u64>,
) -> Result<Value, String> {
    let (roots, scopes) = core
        .blocking(|core| {
            let db = core.db.lock().map_err(|_| "无法读取自建库来源。")?;
            Ok((library::remote_roots(&db)?, kikoeru::inventory_scopes(&db)?))
        })
        .await?;
    let mut sources = roots
        .iter()
        .filter_map(|root| {
            let ty = root["type"].as_str()?;
            let base = kikoeru::normalize(root["path"].as_str()?).ok()?;
            if !matches!(ty, "kikoeru" | "remote") || kikoeru::is_asmr(&base) {
                return None;
            }
            Some((ty, base, root["status"] != "removed"))
        })
        .collect::<Vec<_>>();
    if sources.iter().any(|s| s.2) {
        sources.retain(|s| s.2);
    }
    let mut result = json!({"workId":id,"state":"unknown","inLibrary":null,"indexed":null,"destination":null,"job":null,"message":null});
    if let Some(root_id) = target {
        // A download inventory bit cannot identify a playable work, and a
        // previous server's result cannot authorize the current server.
        let base = roots
            .iter()
            .find(|root| {
                root["id"] == root_id && root["type"] == "kikoeru" && root["status"] != "removed"
            })
            .and_then(|root| root["path"].as_str())
            .ok_or("Kikoeru 来源已切换。")?;
        if kikoeru::is_asmr(base) {
            return Err("请选择自建 Kikoeru 资料库。".into());
        }
        // Without a downloader only the selected source is relevant. Keep
        // cross-library duplicate prevention for a configured download.
        sources.retain(|(_, path, _)| profile.is_some() && path != base);
    }
    if sources.is_empty() && profile.is_none() && target.is_none() {
        result["message"] = json!("尚未连接自建库，也未配置可用的下载服务。");
        return Ok(result);
    }
    let origin = &scopes;
    let checks = join_all(sources.into_iter().map(|(ty, base, _)| async move {
        if ty == "kikoeru" {
            contains_kikoeru(core, origin, &base, id).await
        } else {
            contains_remote(core, origin, &base, id).await
        }
    }));
    let (mut matches, service, selected) = tokio::join!(
        checks,
        async {
            match profile {
                Some(p) => nas::inventory(core, p, id)
                    .await
                    .unwrap_or_else(|message| json!({"state":"unknown","message":message})),
                None => Value::Null,
            }
        },
        async {
            if let Some(root) = target {
                let page = origin.search(core, root, id).await;
                Some(match page {
                    Ok(page) => match_target(page, id),
                    Err(_) => json!({"state":"unavailable"}),
                })
            } else {
                None
            }
        }
    );
    if let Some(selected) = selected {
        matches.push(match selected["state"].as_str() {
            Some("found") => Some(true),
            Some("missing") => Some(false),
            _ => None,
        });
        result["kikoeru"] = selected;
    }
    result["job"] = service["job"].clone();
    if let Some(status) = service.get("mediaStatus") {
        result["mediaStatus"] = status.clone();
    }
    result["destination"] = service["destination"].clone();
    if matches.contains(&Some(true)) || service["state"] == "exists" {
        result["state"] = json!("exists");
        result["inLibrary"] = service["inLibrary"].clone();
        if matches.contains(&Some(true)) {
            result["indexed"] = json!(true);
            result["message"] = json!("已连接的自建库中已有这部作品，无需重复下载。");
        } else {
            result["indexed"] = service["indexed"].clone();
            result["message"] = service["message"].clone();
        }
    } else if matches.contains(&None) {
        result["message"] =
            json!("暂时无法确认已连接的自建库中是否有这部作品，请检查连接或登录状态后重试。");
    } else if service["state"] == "unknown" {
        result["message"] = service["message"].clone();
    } else {
        result["state"] = json!("missing");
        result["inLibrary"] = service["inLibrary"].clone();
        result["indexed"] = json!(false);
    }
    core.blocking(move |core| {
        let db = core.db.lock().map_err(|_| "无法读取自建库来源。")?;
        if kikoeru::inventory_scopes(&db)? != scopes {
            return Err("Kikoeru 来源或账号已切换，请重新检查自建库的库存。".into());
        }
        Ok(result)
    })
    .await
}

// Number17 can return translations related to a code. Only an unambiguous
// exact match from a complete page is safe to open on the user's behalf.
fn match_target(mut page: Value, id: &str) -> Value {
    let total = page["totalCount"].as_u64();
    let current = page["currentPage"].as_u64();
    let Some(works) = page["items"].as_array_mut() else {
        return json!({"state":"unavailable"});
    };
    if current != Some(1) || total != Some(works.len() as u64) {
        return json!({"state":"conflict"});
    }
    if works.is_empty() {
        return json!({"state":"missing"});
    }
    let mut found = None;
    for work in works {
        let meta = &work["metadataJson"];
        if !matches_work(meta, id) {
            continue;
        }
        if found.is_some()
            || meta["source_type"]
                .as_str()
                .is_some_and(|v| !v.is_empty() && !v.eq_ignore_ascii_case("RJ"))
            || ["rjCode", "rj_code", "product_id", "source_id"]
                .iter()
                .any(|key| {
                    meta[key].as_str().is_some_and(|s| !s.trim().is_empty())
                        && !nas::work_id(&meta[key]).is_ok_and(|code| code == id)
                })
        {
            return json!({"state":"conflict"});
        }
        found = Some(work.take());
    }
    match found {
        Some(work) => json!({"state":"found","work":work}),
        None => json!({"state":"conflict"}),
    }
}

fn matches_work(work: &Value, id: &str) -> bool {
    for key in ["rjCode", "rj_code", "product_id", "source_id"] {
        if work[key].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return nas::work_id(&work[key]).is_ok_and(|s| s == id);
        }
    }
    if work["source_type"]
        .as_str()
        .is_some_and(|s| !s.eq_ignore_ascii_case("RJ"))
    {
        return false;
    }
    let number = match &work["id"] {
        Value::String(s) => s.to_owned(),
        Value::Number(n) => n.to_string(),
        _ => return false,
    };
    nas::work_id(&json!(format!("RJ{number}"))).is_ok_and(|s| s == id)
}

pub(crate) async fn contains_kikoeru(
    core: &Arc<Core>,
    origin: &kikoeru::InventorySources,
    base: &str,
    id: &str,
) -> Option<bool> {
    let number = id.get(2..)?.parse::<u32>().ok()?;
    match read(core, origin, base, &format!("/api/work/{number}")).await? {
        (404, _) | (200, None) => Some(false),
        (200, Some(work)) => matches_work(&work, id).then_some(true),
        (500, _) => {
            let search = read(
                core,
                origin,
                base,
                &format!("/api/search/{id}?page=1&pageSize=100"),
            )
            .await?;
            let (200, Some(page)) = (match search.0 {
                404 | 405 => {
                    read(
                        core,
                        origin,
                        base,
                        &format!("/api/search?keyword={id}&page=1&pageSize=100"),
                    )
                    .await?
                }
                _ => search,
            }) else {
                return None;
            };
            let works = page["works"].as_array()?;
            if page["pagination"]["currentPage"] != 1
                || page["pagination"]["totalCount"] != works.len()
            {
                return None;
            }
            match works.as_slice() {
                [] => Some(false),
                [work] if matches_work(work, id) => Some(true),
                _ => None,
            }
        }
        _ => None,
    }
}

async fn contains_remote(
    core: &Arc<Core>,
    origin: &kikoeru::InventorySources,
    base: &str,
    id: &str,
) -> Option<bool> {
    let mut seen = HashSet::new();
    let mut cursor = String::new();
    for _ in 0..50 {
        let mut path = format!("/api/works?q={id}&limit=200");
        if !cursor.is_empty() {
            path.push('&');
            path.push_str(
                &url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("cursor", &cursor)
                    .finish(),
            );
        }
        let (200, Some(page)) = read(core, origin, base, &path).await? else {
            return None;
        };
        if page["items"]
            .as_array()?
            .iter()
            .any(|v| nas::work_id(&v["rjCode"]).is_ok_and(|s| s == id))
        {
            return Some(true);
        }
        match page.get("nextCursor")? {
            Value::Null => return Some(false),
            Value::String(s) if !s.is_empty() && s.len() <= 4096 && seen.insert(s.clone()) => {
                cursor = s.clone()
            }
            _ => return None,
        }
    }
    None
}

// Preserve the difference between a genuinely empty 200 response and JSON
// null. Some Kikoeru forks return no response body for absent work IDs.
async fn read(
    core: &Arc<Core>,
    origin: &kikoeru::InventorySources,
    base: &str,
    path: &str,
) -> Option<(u16, Option<Value>)> {
    let url = Url::parse(base).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let response = kikoeru::inventory_response(core, origin, base, path)
        .await
        .ok()?;
    let status = response.status().as_u16();
    if status != 200 {
        return Some((status, None));
    }
    let length = response.content_length();
    let bytes = read_bytes(response, MAX_JSON).await.ok()?;
    if length.is_some_and(|n| n != bytes.len() as u64) {
        return None;
    }
    let body = if bytes.is_empty() {
        None
    } else {
        Some(serde_json::from_slice(&bytes).ok()?)
    };
    Some((status, body))
}

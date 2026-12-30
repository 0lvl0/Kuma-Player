use super::{comic::CODE, read_bytes};
use crate::Core;
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;
use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    time::Duration,
};
use tokio::sync::Mutex;

const TTL: i64 = 30 * 24 * 60 * 60 * 1000;
#[derive(Default)]
pub(super) struct Requests([Mutex<()>; 32]);

fn label(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
}

pub(super) fn parse(data: &Value, code: &str) -> Option<Value> {
    let product = data.as_array()?.iter().find(|item| {
        let ids = [&item["product_id"], &item["workno"]];
        ids.iter().any(|id| !id.is_null()) && ids.iter().all(|id| id.is_null() || *id == code)
    })?;
    let mut localized = HashMap::new();
    for tag in product["genres_replaced"].as_array().into_iter().flatten() {
        if let Some(name) = label(&tag["name"]) {
            if tag["id"].is_string() || tag["id"].is_number() {
                localized.insert(&tag["id"], name);
            }
        }
    }
    let mut labels: Vec<Value> = Vec::new();
    for tag in product["genres"].as_array()? {
        let original = label(&tag["name_base"]).or_else(|| label(&tag["name"]));
        let translation = localized
            .get(&tag["id"])
            .copied()
            .or_else(|| label(&tag["name"]));
        if let (Some(original), Some(name)) = (original, translation) {
            if let Some(item) = labels.iter_mut().find(|v| v["original"] == original) {
                item["label"] = json!(name);
            } else {
                labels.push(json!({"original":original, "label":name}));
            }
        }
    }
    Some(Value::Array(labels))
}

async fn fetch(core: &Core, code: &str) -> Option<Value> {
    let response = core
        .http
        .get("https://www.dlsite.com/maniax/api/=/product.json")
        .query(&[("workno", code), ("locale", "zh_CN")])
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = read_bytes(response, 256 * 1024).await.ok()?;
    parse(&serde_json::from_slice(&bytes).ok()?, code)
}

pub(super) async fn get(core: &Arc<Core>, payload: &Value) -> Value {
    let Some(code) = payload.as_str().filter(|s| CODE.is_match(s)) else {
        return json!([]);
    };
    let mut hasher = DefaultHasher::new();
    code.hash(&mut hasher);
    let _guard = core.services.tags.0[hasher.finish() as usize % 32]
        .lock()
        .await;
    let lookup = code.to_owned();
    let existing = core
        .blocking(move |core| {
            Ok(core.db.lock().ok().and_then(|db| {
                db.query_row(
                    "SELECT tags_json,fetched_at FROM voice_comic_dlsite_tags WHERE code=?",
                    [lookup],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )
                .ok()
            }))
        })
        .await
        .ok()
        .flatten();
    let now = Utc::now().timestamp_millis();
    let mut saved = json!([]);
    if let Some((text, stamp)) = existing {
        if let Ok(value @ Value::Array(_)) = serde_json::from_str(&text) {
            if (0..TTL).contains(&now.saturating_sub(stamp)) {
                return value;
            }
            saved = value;
        }
    }
    let Some(tags) = fetch(core, code).await else {
        return saved;
    };
    let code = code.to_owned();
    let encoded = tags.to_string();
    let _ = core
        .blocking(move |core| {
            let db = core.db.lock().map_err(|_| "资料库不可用")?;
            let _ = db.execute(
                "INSERT OR REPLACE INTO voice_comic_dlsite_tags VALUES (?,?,?)",
                params![code, encoded, now],
            );
            Ok(())
        })
        .await;
    tags
}

//! Best-effort DLsite lookup. The scanner owns the local catalog; this cache is
//! overlaid at read time, without ever changing a source file or edition ID.
use super::{catalog, UNAVAILABLE};
use crate::{
    library::metadata,
    services::{comic::CODE, covers},
    Core,
};
use chrono::Utc;
use futures_util::{stream, StreamExt};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{collections::HashSet, future::Future, sync::Arc};
use tokio::sync::{Mutex, Notify};

const BATCH: usize = 6;
const CONCURRENT: usize = 2;
const RETRY: i64 = 3600;
const TTL: i64 = 30 * 24 * 3600;

#[derive(Default)]
pub(crate) struct Requests {
    gate: Mutex<usize>,
    stop: Notify,
}

impl Requests {
    pub(crate) fn cancel(&self) {
        self.stop.notify_waiters();
    }
}

pub(crate) fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS local_comic_enrichment (
            id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE,
            metadata_json TEXT, cover_path TEXT, next_attempt INTEGER NOT NULL
        );",
    )
    .map_err(|e| e.to_string())
}

// iOS can move the app data container on upgrade. Never probe the old path:
// resolve only our own cache filenames beneath the current container.
#[cfg(any(test, target_os = "ios"))]
pub(crate) fn rebind_covers(core: &Core) -> Result<(), String> {
    use crate::library;
    use std::path::Path;
    fn repair(db: &Connection, dir: &Path) -> rusqlite::Result<()> {
        let tx = db.unchecked_transaction()?;
        let sql = "SELECT code,cover_path FROM local_comic_enrichment WHERE cover_path IS NOT NULL";
        let entries = tx
            .prepare(sql)?
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (code, old) in entries {
            let path = Path::new(&old);
            if path.parent() == Some(dir) || !CODE.is_match(&code) {
                continue;
            }
            let next = path
                .extension()
                .and_then(|e| e.to_str())
                .filter(|ext| matches!(*ext, "png" | "jpg"))
                .map(|ext| dir.join(format!("comic-{code}.{ext}")))
                .filter(|file| library::is_bound_path(file) && file.is_file());
            tx.execute(
                "UPDATE local_comic_enrichment SET cover_path=?1,
                 next_attempt=CASE WHEN ?1 IS NULL THEN 0 ELSE next_attempt END WHERE code=?2",
                params![next.as_deref().and_then(Path::to_str), code],
            )?;
        }
        tx.commit()
    }
    let dir = library::canonical(&core.data_dir)
        .map_err(|_| UNAVAILABLE)?
        .join("covers");
    repair(&*catalog(core)?, &dir).map_err(|_| UNAVAILABLE.into())
}

fn text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('\0') && s.encode_utf16().count() <= 32_768)
}

// Audio accepts a single unnumbered record for old responses. Here we require
// an explicit match, including both IDs when the response provides both.
fn product(bytes: &[u8], code: &str) -> Option<Value> {
    let raw: Value = serde_json::from_slice(bytes).ok()?;
    if let [item] = raw.as_array()?.as_slice() {
        if item["product_id"].is_null() && item["workno"].is_null() {
            return None;
        }
    }
    let item = metadata::parse(&raw, code)?;
    let title = text(&item["title"]).filter(|s| !s.eq_ignore_ascii_case(code))?;
    let mut seen = HashSet::new();
    let tags: Vec<_> = item["genres"]
        .as_array()?
        .iter()
        .filter_map(text)
        .filter(|s| s.encode_utf16().count() <= 512 && seen.insert(s.to_lowercase()))
        .take(500)
        .collect();
    Some(
        json!({"title":title, "circle":text(&item["circle"]), "tags":tags,
                "coverImageUrl":item["coverImageUrl"]}),
    )
}

pub(crate) fn apply(core: &Core, db: &Connection, works: &mut [Value]) -> Result<(), String> {
    let mut lookup = db
        .prepare_cached(
            "SELECT id,metadata_json,cover_path FROM local_comic_enrichment WHERE code=?",
        )
        .map_err(|_| UNAVAILABLE)?;
    for work in works {
        let Some(code) = work["externalId"].as_str().filter(|s| CODE.is_match(s)) else {
            continue;
        };
        let Ok((id, data, path)) = lookup.query_row([code], |row| {
            Ok((
                row.get::<_, u64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        }) else {
            continue;
        };
        let Ok(item) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        if let Some(title) = text(&item["title"]) {
            if work["metadataJson"]["localTitleFromMetadata"] == true {
                work["metadataJson"]["localTitle"] = work["title"].clone();
            }
            work["title"] = json!(title);
            work["metadataJson"]["work_name"] = json!(title);
        }
        if work["creator"].is_null() && item["circle"].is_string() {
            work["creator"] = item["circle"].clone();
            work["metadataJson"]["circle"] = item["circle"].clone();
        }
        if work["metadataJson"]["tags"]
            .as_array()
            .is_none_or(Vec::is_empty)
            && item["tags"].is_array()
        {
            work["metadataJson"]["tags"] = item["tags"].clone();
        }
        if work["coverPath"].is_null() {
            if let Some(path) = path {
                work["coverPath"] = json!(core.media.comic_cover(id, &path));
            }
        }
    }
    Ok(())
}

fn enabled(core: &Core) -> bool {
    core.setting("voiceComic.enabled") == true
        && core.setting("voiceComic.localOnlineMetadata") != false
}

struct Job {
    code: String,
    needs_cover: bool,
}

fn pending(core: &Core) -> Result<Vec<Job>, String> {
    if !enabled(core) {
        return Ok(Vec::new());
    }
    let db = catalog(core)?;
    let mut stmt = db
        .prepare_cached(
            "SELECT w.code,max(w.cover IS NOT NULL)=0 AND e.cover_path IS NULL
           FROM local_comic_works w LEFT JOIN local_comic_enrichment e ON w.code=e.code
          WHERE w.code IS NOT NULL AND coalesce(e.next_attempt,0)<=?
          GROUP BY w.code ORDER BY w.code",
        )
        .map_err(|_| UNAVAILABLE)?;
    let rows = stmt
        .query_map([Utc::now().timestamp()], |r| {
            Ok(Job {
                code: r.get(0)?,
                needs_cover: r.get(1)?,
            })
        })
        .map_err(|_| UNAVAILABLE)?;
    rows.filter(|row| !matches!(row, Ok(job) if !CODE.is_match(&job.code)))
        .take(BATCH + 1)
        .collect::<rusqlite::Result<_>>()
        .map_err(|_| UNAVAILABLE.into())
}

fn current(core: &Core, code: &str) -> bool {
    enabled(core)
        && catalog(core).is_ok_and(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM local_comic_works WHERE code=?)",
                [code],
                |row| row.get::<_, bool>(0),
            )
            .unwrap_or(false)
        })
}

fn store(
    core: &Core,
    code: &str,
    item: Option<Value>,
    cover: Option<Vec<u8>>,
) -> Result<bool, String> {
    if !current(core, code) {
        return Ok(false);
    }
    let path = cover.and_then(|bytes| {
        let format = image::guess_format(&bytes).ok()?;
        let small = covers::thumbnail(bytes, format)?;
        let ext = match image::guess_format(&small).ok()? {
            image::ImageFormat::Png => "png",
            image::ImageFormat::Jpeg => "jpg",
            _ => return None,
        };
        metadata::store_cover(&core.data_dir, &format!("comic-{code}.{ext}"), &small)
    });
    let saved = item.as_ref().map(|data| {
        json!({
            "title":data["title"], "circle":data["circle"], "tags":data["tags"]
        })
        .to_string()
    });
    let retry = item.is_none()
        || (item
            .as_ref()
            .is_some_and(|v| v["coverImageUrl"].is_string())
            && path.is_none());
    let next = Utc::now().timestamp() + if retry { RETRY } else { TTL };
    if !enabled(core) {
        return Ok(false);
    }
    let changed = catalog(core)?
        .execute(
            "INSERT INTO local_comic_enrichment(code,metadata_json,cover_path,next_attempt)
         SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM local_comic_works WHERE code=?1)
         ON CONFLICT(code) DO UPDATE SET
           metadata_json=coalesce(excluded.metadata_json,metadata_json),
           cover_path=coalesce(excluded.cover_path,cover_path),next_attempt=excluded.next_attempt",
            params![code, saved, path.as_deref().and_then(|p| p.to_str()), next],
        )
        .map_err(|_| UNAVAILABLE)?;
    Ok(changed > 0 && saved.is_some())
}

async fn batch<F, Fut>(core: &Arc<Core>, fetch: F) -> Result<Value, String>
where
    F: Fn(String, u64, usize) -> Fut + Sync,
    Fut: Future<Output = Option<Vec<u8>>> + Send,
{
    let requests = &core.services.local_enrich;
    let idle = json!({"updated":0, "more":false});
    let run = async {
        // Adding a second folder supersedes the first UI request, not the
        // underlying download. Wait for that batch, then pick up any new codes
        // and tell the live caller about both sets of changes.
        let (mut progress, prior) = match requests.gate.try_lock() {
            Ok(guard) => (guard, 0),
            Err(_) => {
                let guard = requests.gate.lock().await;
                let prior = *guard;
                (guard, prior)
            }
        };
        *progress = 0;
        let mut jobs = core.blocking(pending).await?;
        let more = jobs.len() > BATCH;
        jobs.truncate(BATCH);
        let fetch = &fetch;
        let mut results = stream::iter(jobs)
            .map(|job| async move {
                let code = job.code;
                let key = code.clone();
                if !core.blocking(move |c| Ok(current(c, &key))).await? {
                    return Ok::<_, String>((false, false));
                }
                let url = format!("https://www.dlsite.com/maniax/api/=/product.json?workno={code}");
                let data = fetch(url, 8, 1024 * 1024).await;
                let mut item = data.as_deref().and_then(|bytes| product(bytes, &code));
                let cover = if let Some(value) = item.as_mut() {
                    if !job.needs_cover {
                        value["coverImageUrl"] = Value::Null;
                    }
                    if let Some(url) = value["coverImageUrl"].as_str() {
                        let key = code.clone();
                        if !core.blocking(move |c| Ok(current(c, &key))).await? {
                            return Ok((false, false));
                        }
                        fetch(url.to_owned(), 10, 12 * 1024 * 1024).await
                    } else {
                        None
                    }
                } else {
                    None
                };
                let updated = core.blocking(move |c| store(c, &code, item, cover)).await?;
                Ok((updated, data.is_some()))
            })
            .buffer_unordered(CONCURRENT);
        let mut online = false;
        while let Some(result) = results.next().await {
            let (saved, reached) = result?;
            *progress += usize::from(saved);
            online |= reached;
        }
        // A whole batch of transport failures should not walk the entire
        // catalog while offline. Individual misses are retried after backoff.
        *progress += prior;
        Ok(json!({"updated":*progress, "more":more && online}))
    };
    tokio::select! {
        biased;
        _ = requests.stop.notified() => Ok(idle),
        result = run => result,
    }
}

pub(crate) async fn refresh(core: &Arc<Core>) -> Result<Value, String> {
    batch(core, |url, timeout, limit| async move {
        metadata::fetch(core, &url, timeout, limit).await
    })
    .await
}

#[cfg(test)]
mod tests;

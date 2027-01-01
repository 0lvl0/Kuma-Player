use super::*;
use std::sync::{OnceLock, Weak};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

fn keeps_local_title(meta: &Value) -> bool {
    meta["localTitleOverride"] == true
        || (meta["localMetadataOverride"] == true && meta.get("localCreatorOverride").is_none())
}

pub(super) fn edit(db: &Connection, p: &Value) -> Fallible<Value> {
    let stable = required(&p["stableId"], 8192)?;
    let mut meta = decoded(
        db.query_row(
            "SELECT w.metadata_json FROM works w JOIN library_roots r ON w.root_id=r.id
        WHERE w.stable_id=? AND w.source_type='local' AND r.status!='removed'",
            [stable],
            |r| r.get(0),
        )
        .optional()?
        .ok_or("本地作品不存在或来源已变更，请刷新资料库。")?,
    );
    let title = p["title"].as_str().map(str::trim);
    if title == Some("") {
        return Err("作品标题不能为空。".into());
    }
    let creator = p["creator"].as_str();
    if let Some(tags) = p.get("tags") {
        if !tags
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string))
        {
            return Err("作品标签无效。".into());
        }
        meta["genres"] = tags.clone();
        meta["localGenresOverride"] = json!(true);
    }
    // Preserve the old combined override before adding a per-field creator flag.
    if title.is_some() || (creator.is_some() && keeps_local_title(&meta)) {
        meta["localTitleOverride"] = json!(true);
    }
    if let Some(name) = creator {
        meta["localCreatorOverride"] = json!(!name.trim().is_empty());
    }
    if title.is_some() || creator.is_some() {
        meta["localMetadataOverride"] = json!(true);
    }
    let text = if meta.is_null() {
        None
    } else {
        Some(meta.to_string())
    };
    db.execute("UPDATE works SET title=coalesce(?,title),creator=coalesce(?,creator),metadata_json=? WHERE stable_id=?",
        params![title,creator,text,stable])?;
    Ok(Value::Null)
}

pub(super) fn clear(db: &Connection, p: &Value) -> Fallible<Value> {
    let ids = p["stableIds"]
        .as_array()
        .filter(|ids| ids.len() <= 100000 && ids.iter().all(|s| required(s, 8192).is_ok()))
        .ok_or("待同步作品范围无效。")?;
    let removed = db.execute(
        "DELETE FROM works WHERE stable_id IN (SELECT value FROM json_each(?))
      AND metadata_json IS NULL AND rj_code IS NOT NULL AND source_type='local'
      AND root_id IN (SELECT id FROM library_roots WHERE status!='removed')",
        [serde_json::to_string(ids)?],
    )?;
    Ok(json!({"removed":removed}))
}

pub(super) fn valid(code: &str) -> bool {
    code.strip_prefix("RJ")
        .is_some_and(|d| (6..=8).contains(&d.len()) && d.bytes().all(|b| b.is_ascii_digit()))
}

// Only immutable row numbers wait in the connection's temporary store. They
// are deduplicated across rescans and disappear with the catalog row or app.
// Never block the scanner on a full network pool or a cleanup writer.
pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS pending_metadata(
             work_id INTEGER PRIMARY KEY, batch INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0
         );
         CREATE TEMP TRIGGER IF NOT EXISTS remove_metadata_job AFTER DELETE ON main.works
         BEGIN DELETE FROM pending_metadata WHERE work_id=OLD.id; END;",
    )
}

const WORKERS: usize = 4;
pub(super) type Workers = OnceLock<watch::Sender<()>>;

pub(super) fn wake(core: &Arc<Core>) {
    let wake = core.scan.metadata.get_or_init(|| {
        let (send, _) = watch::channel(());
        for _ in 0..WORKERS {
            tokio::spawn(worker(Arc::downgrade(core), send.subscribe()));
        }
        send
    });
    wake.send_replace(());
}

struct Job {
    row: u64,
    batch: u64,
    id: String,
    code: String,
    cancel: CancellationToken,
}

fn claim(core: &Core) -> Result<Option<Job>, String> {
    let db = lock(&core.db).map_err(|e| e.to_string())?;
    let row = db
        .query_row(
            "UPDATE pending_metadata SET claimed=1 WHERE work_id=(
            SELECT work_id FROM pending_metadata WHERE claimed=0 ORDER BY work_id LIMIT 1)
         RETURNING work_id,batch",
            [],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((row, batch)) = row else {
        return Ok(None);
    };
    let (id, code) = db
        .query_row(
            "SELECT stable_id,rj_code FROM works WHERE id=?",
            [row],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let cancel = core.scan.cancellation(batch).ok_or("扫描状态不可用")?;
    Ok(Some(Job {
        row,
        batch,
        id,
        code,
        cancel,
    }))
}

async fn worker(owner: Weak<Core>, mut wake: watch::Receiver<()>) {
    while wake.changed().await.is_ok() {
        loop {
            let Some(core) = owner.upgrade() else { return };
            let Ok(Some(job)) = core.blocking(claim).await else {
                break;
            };
            drop(core);
            let Job {
                row,
                batch,
                id,
                code,
                cancel,
            } = job;
            let admission = async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let core = owner.upgrade()?;
                let active = core.scan.pending.clone().read_owned().await;
                Some((core, active))
            };
            // Wait only for actual I/O during cleanup. A cancelled scan can
            // abandon its delay or HTTP request, but not a committed event.
            if let Some(Some((core, _active))) = cancel.run_until_cancelled(admission).await {
                if let Ok(result) = load(&core, &id, &code, false, Some((row, cancel))).await {
                    if result["updated"] == true {
                        core.emit(
                            "library:metadataUpdated",
                            json!({"id":id,"title":result["title"],
                            "metadataJson":result["metadata"],"coverPath":result["coverPath"]}),
                        );
                    }
                }
            }
            let Some(core) = owner.upgrade() else { return };
            let _ = core
                .blocking(move |core| {
                    let db = lock(&core.db).map_err(|e| e.to_string())?;
                    db.execute(
                        "DELETE FROM pending_metadata WHERE work_id=? AND batch=?",
                        params![row, batch],
                    )
                    .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await;
        }
    }
}

pub(super) async fn refresh(core: &Arc<Core>, p: &Value) -> Fallible<Value> {
    let _pending = core.scan.pending.read().await;
    let id = p["stableId"].as_str().unwrap_or_default();
    let code = p["rjCode"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_uppercase();
    load(core, id, &code, p["force"] == true, None).await
}

fn target(db: &Connection, id: &str, code: &str) -> Fallible<Option<(u64, Value, Value)>> {
    Ok(db.query_row("SELECT w.id,w.title,w.metadata_json FROM works w JOIN library_roots r ON w.root_id=r.id
        WHERE w.stable_id=? AND w.rj_code=? AND w.source_type='local' AND r.status!='removed'",
        params![id,code],|r|Ok((r.get(0)?,json!(r.get::<_,Option<String>>(1)?),decoded(r.get(2)?)))).optional()?)
}

async fn load(
    core: &Arc<Core>,
    id: &str,
    code: &str,
    force: bool,
    job: Option<(u64, CancellationToken)>,
) -> Fallible<Value> {
    let invalid = json!({"updated":false,"reason":"invalid_work"});
    let cached = json!({"updated":false,"reason":"already_cached"});
    if !valid(code) || id.is_empty() {
        return Ok(invalid);
    }
    let (entry, rj) = (id.to_owned(), code.to_owned());
    let Some((key, _, meta)) = core
        .blocking(move |core| {
            let db = lock(&core.db).map_err(|e| e.to_string())?;
            target(&db, &entry, &rj).map_err(|e| e.to_string())
        })
        .await?
    else {
        return Ok(invalid);
    };
    if job
        .as_ref()
        .is_some_and(|(row, cancel)| *row != key || cancel.is_cancelled())
    {
        return Ok(invalid);
    }
    if !force && !meta.is_null() {
        return Ok(cached);
    }
    let cancel = job.map(|(_, cancel)| cancel).unwrap_or_default();
    let request = async {
        let url = format!("https://www.dlsite.com/maniax/api/=/product.json?workno={code}");
        let bytes = fetch(core, &url, 10, 2 * 1024 * 1024).await?;
        let metadata = parse(&serde_json::from_slice(&bytes).ok()?, code)?;
        let cover = if let Some(url) = metadata["coverImageUrl"].as_str() {
            download(core, code, url).await
        } else {
            None
        };
        Some((metadata, cover))
    };
    let Some(Some((metadata, cover))) = cancel.run_until_cancelled(request).await else {
        return Ok(json!({"updated":false,"reason":"fetch_failed"}));
    };
    let (id, code, core) = (id.to_owned(), code.to_owned(), core.clone());
    tokio::task::spawn_blocking(move || {
        let db = lock(&core.db)?;
        if cancel.is_cancelled() {
            return Ok(invalid);
        }
        save_result(&core, &db, &id, &code, key, force, (metadata, cover))
    })
    .await?
}

fn save_result(
    core: &Core,
    db: &Connection,
    id: &str,
    code: &str,
    key: u64,
    force: bool,
    result: (Value, Option<PathBuf>),
) -> Fallible<Value> {
    let (metadata, cover) = result;
    let invalid = json!({"updated":false,"reason":"invalid_work"});
    let cached = json!({"updated":false,"reason":"already_cached"});
    // Revalidate the immutable row id after all network I/O. A deleted and
    // rescanned work has a different id even if its path and RJ are unchanged.
    let Some((current, title, mut local)) = target(db, id, code)? else {
        return Ok(invalid);
    };
    if current != key {
        return Ok(invalid);
    }
    if !force
        && !local.is_null()
        && local["localMetadataOverride"] != true
        && local["localGenresOverride"] != true
    {
        return Ok(cached);
    }
    let title = if keeps_local_title(&local) || metadata["title"].is_null() {
        title
    } else {
        metadata["title"].clone()
    };
    if let Some(fields) = metadata.as_object() {
        for (k, v) in fields {
            if k == "genres" && local["localGenresOverride"] == true {
                continue;
            }
            local[k] = v.clone();
        }
    }
    db.execute(
        "UPDATE works SET title=?,metadata_json=?,cover_path=coalesce(?,cover_path) WHERE id=?",
        params![
            title.as_str(),
            local.to_string(),
            cover.as_deref().and_then(Path::to_str),
            key
        ],
    )?;
    Ok(
        json!({"updated":true,"metadata":local,"title":title,"coverPath":cover.as_deref().and_then(Path::to_str).map(|path|core.media.indexed(key, None, path))}),
    )
}

fn clean(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn cover_url(raw: &str) -> Option<String> {
    if raw.contains('\\') || raw.chars().any(|c| c.is_control()) {
        return None;
    }
    let url = if raw.starts_with("//") {
        format!("https:{raw}")
    } else if raw.starts_with('/') || raw.starts_with("modpub/") {
        format!("https://img.dlsite.jp/{}", raw.trim_start_matches('/'))
    } else if ["doujin/", "professional/", "books/"]
        .iter()
        .any(|dir| raw.starts_with(dir))
    {
        format!("https://img.dlsite.jp/modpub/images2/work/{raw}")
    } else if raw.contains(':') {
        raw.to_owned()
    } else {
        format!("https://img.dlsite.jp/modpub/images2/work/doujin/{raw}")
    };
    let parsed = url::Url::parse(&url).ok()?;
    if parsed.scheme() != "https"
        || !matches!(parsed.host_str(), Some("img.dlsite.jp" | "img.dlsite.net"))
        || parsed.port().is_some()
        || parsed.password().is_some()
        || !parsed.username().is_empty()
        || parsed.fragment().is_some()
    {
        return None;
    }
    Some(parsed.to_string())
}

pub(crate) fn parse(data: &Value, code: &str) -> Option<Value> {
    // Recent product.json responses include nested image_main and genres.
    // Retain support for older clients' work_image, genre and maker shape.
    let rows = data.as_array()?;
    let item = rows.iter().find(|item| {
        let mut ids = [&item["product_id"], &item["workno"]]
            .into_iter()
            .filter(|v| !v.is_null())
            .peekable();
        item.is_object()
            && (ids.peek().is_some() || rows.len() == 1)
            && ids.all(|v| clean(v).is_some_and(|s| s.eq_ignore_ascii_case(code)))
    })?;
    let title = clean(&item["work_name"]).or_else(|| clean(&item["product_name"]))?;
    let circle = clean(&item["maker_name"]).or_else(|| clean(&item["maker"]));
    let strings = |names: &[&str]| {
        names
            .iter()
            .find_map(|key| item[*key].as_array())
            .into_iter()
            .flatten()
            .filter_map(|v| clean(v).or_else(|| clean(&v["name"])))
            .collect::<Vec<_>>()
    };
    let cover = [&item["image_main"], &item["work_image"]]
        .into_iter()
        .flat_map(|v| [v, &v["url"], &v["relative_url"], &v["path_short"]])
        .filter_map(clean)
        .find_map(cover_url);
    Some(
        json!({"title":title,"circle":circle,"genres":strings(&["genres","genre"]),
        "voiceActors":strings(&["voiceactors","voiceActors","vas"]),"coverImageUrl":cover}),
    )
}

#[test]
fn product_formats_reject_mismatches_and_untrusted_hostnames() {
    let code = "RJ01000001";
    let records = json!([
        {"workno":"RJ01000002","product_id":code,"work_name":"wrong"},
        {"workno":code,"product_name":"Title","maker_name":"Circle","genres":[{"name":"Tag"}],
          "image_main":{"path_short":"doujin/RJ01001000/RJ01000001_img_main.jpg"}}]);
    let metadata = parse(&records, code).unwrap();
    assert_eq!(metadata["title"], "Title");
    assert_eq!(metadata["circle"], "Circle");
    assert_eq!(metadata["genres"], json!(["Tag"]));
    assert_eq!(
        metadata["coverImageUrl"],
        "https://img.dlsite.jp/modpub/images2/work/doujin/RJ01001000/RJ01000001_img_main.jpg"
    );
    let legacy = parse(
        &json!([{"work_name":"Title","maker":"Old","voiceactors":["Actor"],"genre":["A"],
        "work_image":"img/ RJ01000001.jpg"}]),
        code,
    )
    .unwrap();
    assert_eq!(legacy["circle"], "Old");
    assert_eq!(legacy["voiceActors"], json!(["Actor"]));
    assert_eq!(legacy["genres"], json!(["A"]));
    assert!(legacy["coverImageUrl"]
        .as_str()
        .unwrap()
        .ends_with("RJ01000001.jpg"));
    assert!(cover_url("https://img.dlsite.jp.evil.invalid/cover.jpg").is_none());
    assert!(cover_url("http://img.dlsite.jp/cover.jpg").is_none());
    assert!(cover_url("//127.0.0.1/media").is_none());
}

pub(crate) async fn fetch(core: &Core, url: &str, timeout: u64, max: usize) -> Option<Vec<u8>> {
    let mut response = core
        .http
        .get(url)
        .timeout(Duration::from_secs(timeout))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if data.len() + chunk.len() > max {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    Some(data)
}

async fn download(core: &Core, code: &str, url: &str) -> Option<PathBuf> {
    let data = fetch(core, url, 15, 16 * 1024 * 1024).await?;
    let ext = match image::guess_format(&data).ok()? {
        image::ImageFormat::Jpeg => "jpg",
        image::ImageFormat::Png => "png",
        image::ImageFormat::WebP => "webp",
        image::ImageFormat::Gif => "gif",
        _ => return None,
    };
    let storage = core.data_dir.clone();
    let name = format!("{code}.{ext}");
    tokio::task::spawn_blocking(move || store_cover(&storage, &name, &data))
        .await
        .ok()?
}

pub(crate) fn store_cover(storage: &Path, name: &str, bytes: &[u8]) -> Option<PathBuf> {
    use std::io::Write;
    let dir = scan::canonical(storage).ok()?.join("covers");
    std::fs::create_dir_all(&dir).ok()?;
    if !is_bound_path(&dir) {
        return None;
    }
    let path = dir.join(name);
    let mut tmp = tempfile::NamedTempFile::new_in(&dir).ok()?;
    tmp.write_all(bytes).ok()?;
    tmp.persist(&path).ok()?;
    Some(path)
}

/// Repair only our legacy RJ cache names under this application's own alias.
/// Never follow a replacement link in the library, covers directory or file.
pub(crate) fn repair_downloaded_covers(db: &Connection, storage: &Path) -> Fallible<()> {
    let raw = storage.join("covers");
    let dir = scan::canonical(storage)?.join("covers");
    if raw == dir || !is_bound_path(&dir) {
        return Ok(());
    }
    let tx = db.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare(
            "SELECT id,rj_code,cover_path FROM works
            WHERE source_type='local' AND rj_code IS NOT NULL AND metadata_json IS NOT NULL
              AND cover_path>=?1 AND cover_path<?2",
        )?;
        let rows = stmt
            .query_map(
                params![raw.join("RJ").to_str(), raw.join("RK").to_str()],
                |r| {
                    Ok((
                        r.get::<_, u64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, code, old) in rows {
            let path = Path::new(&old);
            if !valid(&code)
                || path.parent() != Some(raw.as_path())
                || path.file_stem() != Some(code.as_ref())
                || !matches!(
                    path.extension().and_then(|s| s.to_str()),
                    Some("jpg" | "png" | "webp" | "gif")
                )
            {
                continue;
            }
            let next = dir.join(path.file_name().ok_or("封面路径无效")?);
            if next.is_file() && is_bound_path(&next) {
                tx.execute(
                    "UPDATE works SET cover_path=? WHERE id=?",
                    params![next.to_str().ok_or("封面路径无效")?, id],
                )?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn creator_edits_preserve_legacy_titles_without_freezing_synced_titles() {
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::open(tmp.path().join("state")).unwrap();
    let root = tmp.path().join("library");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("test.wav"), b"music").unwrap();
    allow_scan(&core, &root).unwrap();
    core.dispatch("library:scan", json!({"rootPath":root}))
        .await
        .unwrap();
    let db = core.db.lock().unwrap();
    let (key, id): (u64, String) = db
        .query_row("SELECT id,stable_id FROM works", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    for (initial, creator, expected) in [
        (json!({"localMetadataOverride":true}), "作者", "旧标题"),
        (json!({"localMetadataOverride":true}), "", "旧标题"),
        (
            json!({"localMetadataOverride":true,"localCreatorOverride":false}),
            "作者",
            "同步标题",
        ),
        (json!({}), "作者", "同步标题"),
    ] {
        db.execute(
            "UPDATE works SET title='旧标题',metadata_json=?,rj_code='RJ123456' WHERE id=?",
            params![initial.to_string(), key],
        )
        .unwrap();
        edit(&db, &json!({"stableId":id,"creator":creator})).unwrap();
        let refreshed = save_result(
            &core,
            &db,
            &id,
            "RJ123456",
            key,
            true,
            (json!({"title":"同步标题"}), None),
        )
        .unwrap();
        assert_eq!(refreshed["title"], expected);
        assert_eq!(
            refreshed["metadata"]["localCreatorOverride"],
            !creator.is_empty()
        );
    }
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn downloaded_covers_use_real_app_paths_and_repair_only_our_own_old_names() {
    use std::{fs, os::unix::fs::symlink};
    let tmp = tempfile::tempdir().unwrap();
    let real = tmp.path().canonicalize().unwrap().join("storage");
    let alias = tmp.path().join("alias");
    fs::create_dir(&real).unwrap();
    symlink(&real, &alias).unwrap();
    let cover = store_cover(&alias, "RJ123456.jpg", b"first").unwrap();
    assert_eq!(cover, real.join("covers/RJ123456.jpg"));
    store_cover(&alias, "RJ123456.jpg", b"second").unwrap();
    fs::create_dir(real.join("covers/RJ123457.jpg")).unwrap();
    assert!(store_cover(&alias, "RJ123457.jpg", b"error").is_none());
    assert_eq!(fs::read_dir(real.join("covers")).unwrap().count(), 2);
    let core = Core::open(alias.clone()).unwrap();
    let root = tmp.path().join("library");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("test.wav"), b"music").unwrap();
    allow_scan(&core, &root).unwrap();
    core.dispatch("library:scan", json!({"rootPath":root}))
        .await
        .unwrap();
    core.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE works SET cover_path=?,metadata_json='{}',rj_code='RJ123456'",
            [alias.join("covers/RJ123456.jpg").to_str().unwrap()],
        )
        .unwrap();
    drop(core);
    let core = Core::open(alias).unwrap();
    core.start_media().await.unwrap();
    let list = core
        .dispatch("library:listWorks", Value::Null)
        .await
        .unwrap();
    let url = list[0]["coverPath"].as_str().unwrap();
    assert_eq!(
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "second"
    );
    fs::remove_file(&cover).unwrap();
    symlink(root.join("test.wav"), cover).unwrap();
    assert_eq!(core.http.get(url).send().await.unwrap().status(), 403);
}

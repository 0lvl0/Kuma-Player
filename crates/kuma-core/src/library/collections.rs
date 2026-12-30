use super::*;

// Store just enough to resolve the list after restart. playback:rememberWork
// replaces this card with the real directory when playback actually starts.
fn remember_card(core: &Core, db: &Connection, stable: &str, work: &Value) -> Fallible<()> {
    let meta = &work["metadataJson"];
    if work["id"] != stable
        || work["sourceType"] != "kikoeru"
        || work["workKind"] != "folder"
        || meta["provider"] != "kikoeru"
        || !work["rootPaths"]
            .as_array()
            .is_some_and(|paths| paths.len() == 1)
    {
        return Err("Kikoeru 作品与来源不匹配。".into());
    }
    let base = required(&work["rootPaths"][0], 8192)?;
    let cover = if work["coverPath"].is_null() {
        None
    } else {
        Some(
            playback::persistent_input(core, db, &work["coverPath"])?
                .ok_or("封面已失效，请重新打开作品。")?,
        )
    };
    let (root, upstream) = crate::kikoeru::collection_source(
        db,
        stable,
        &meta["kikoeruWorkId"],
        base,
        cover.as_deref(),
    )?;
    // Never copy raw server metadata, playback queues or stream locations.
    let mut summary = json!({"provider":"kikoeru","kikoeruWorkId":upstream,"collectionOnly":true});
    for key in ["circle", "release"] {
        summary[key] = json!(meta[key].as_str());
    }
    for key in ["voiceActors", "genres"] {
        summary[key] = Value::Array(
            meta[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|v| v.is_string())
                .cloned()
                .collect(),
        );
    }
    if meta["durationMs"].as_f64().is_some_and(|ms| ms >= 0.) {
        summary["durationMs"] = meta["durationMs"].clone();
    }
    db.execute(
        "INSERT INTO works(stable_id,root_id,source_type,work_kind,work_path,language,
          external_id,rj_code,title,creator,cover_path,metadata_json,
          audio_count,video_count,image_count,has_subtitles)
         VALUES (?,?,'kikoeru','folder',?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(stable_id) DO NOTHING",
        params![
            stable,
            root,
            base,
            required(&work["language"], 64)?,
            work["externalId"].as_str(),
            work["rjCode"].as_str(),
            work["title"].as_str(),
            work["creator"].as_str(),
            cover,
            summary.to_string(),
            work["audioCount"].as_u64().unwrap_or_default(),
            work["videoCount"].as_u64().unwrap_or_default(),
            work["imageCount"].as_u64().unwrap_or_default(),
            work["hasSubtitles"] == true
        ],
    )?;
    Ok(())
}

fn ensure_collection(db: &Connection, id: u64) -> Fallible<()> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM collections WHERE id=?)",
        [id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err("该列表已不存在，请刷新列表。".into());
    }
    Ok(())
}

fn add_work(core: &Core, db: &Connection, p: &Value) -> Fallible<Value> {
    let work = required(&p["workId"], 8192)?.trim();
    let tx = db.unchecked_transaction()?;
    let collection = match (p.get("collectionId"), p.get("newName")) {
        (Some(id), None) => {
            let id = index(id)?;
            ensure_collection(&tx, id)?;
            id
        }
        (None, Some(name)) => {
            let name = required(name, 8192)?.trim();
            tx.query_row(
                "INSERT INTO collections(name) VALUES (?) RETURNING id",
                [name],
                |r| r.get(0),
            )?
        }
        _ => return Err("请选择已有列表或输入新列表名称。".into()),
    };
    if !p["remote"].is_null() {
        remember_card(core, &tx, work, &p["remote"])?;
    }
    let added = tx.execute(
        "INSERT INTO collection_items VALUES (?,?,?)
         ON CONFLICT(collection_id,work_stable_id) DO NOTHING",
        params![collection, work, now()],
    )? != 0;
    if !added && p.get("newName").is_some() {
        return Err("未能将作品添加至新列表。".into());
    }
    tx.commit()?;
    Ok(json!({"ok":true,"added":added,"collectionId":collection}))
}

fn remove(db: &Connection, collection: u64, work: Option<&str>) -> Fallible<()> {
    let tx = db.unchecked_transaction()?;
    // Identify the affected cards before the collection's cascading delete.
    // Never prune history, an indexed directory or an ID-only favorite.
    if work.is_none_or(|id| id.starts_with("kikoeru:root-")) {
        tx.execute(
            "DELETE FROM works WHERE stable_id IN (
                SELECT work_stable_id FROM collection_items WHERE collection_id=?1
                    AND (?2 IS NULL OR work_stable_id=?2) AND work_stable_id LIKE 'kikoeru:root-%'
                EXCEPT SELECT work_stable_id FROM collection_items WHERE collection_id<>?1
                    AND (?2 IS NULL OR work_stable_id=?2)
             ) AND source_type='kikoeru' AND last_played_at IS NULL AND last_track IS NULL AND progress=0
               AND CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.collectionOnly') END=1
               AND NOT EXISTS(SELECT 1 FROM media_files WHERE work_id=works.id)
               AND NOT EXISTS(SELECT 1 FROM work_favorites WHERE work_stable_id=works.stable_id
                    AND remote_summary_json IS NULL)",
            params![collection, work],
        )?;
    }
    if let Some(work) = work {
        tx.execute(
            "DELETE FROM collection_items WHERE collection_id=? AND work_stable_id=?",
            params![collection, work],
        )?;
    } else if tx.execute("DELETE FROM collections WHERE id=?", [collection])? == 0 {
        return Err("该列表已不存在，请刷新列表。".into());
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn request(core: &Core, db: &Connection, c: &str, mut p: Value) -> Fallible<Value> {
    let id = || index(&p["collectionId"]);
    let name = || required(&p["name"], 8192).map(str::trim);
    let ok = json!({"ok":true});
    match c {
        "favorite:list" => {
            let mut q = db.prepare(
                "SELECT work_stable_id,remote_summary_json FROM work_favorites ORDER BY rowid DESC",
            )?;
            let rows = q.query_map([], |r| {
                Ok(json!({"id":r.get::<_,String>(0)?,"remote":decoded(r.get(1)?)}))
            })?;
            Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
        }
        "favorite:set" => {
            let work = required(&p["id"], 8192)?.to_owned();
            match p["liked"].as_bool().ok_or("收藏参数无效。")? {
                false => {
                    db.execute("DELETE FROM work_favorites WHERE work_stable_id=?", [work])?;
                }
                true => {
                    let snapshot = if p["remote"].is_null() {
                        None
                    } else {
                        // ASMR favorites use a cross-mirror id. Keep the source-scoped
                        // work id inside the snapshot for later cover authorization.
                        required(&p["remote"]["id"], 8192)?;
                        files::map_urls(&mut p["remote"], |url| {
                            core.media.persistent_path(db, url).unwrap_or_default()
                        });
                        Some(p["remote"].to_string())
                    };
                    db.execute(
                        "INSERT OR IGNORE INTO work_favorites VALUES (?,?)",
                        params![work, snapshot],
                    )?;
                }
            }
            Ok(ok)
        }
        "collection:list" => {
            let mut q=db.prepare("SELECT c.id,c.name,(SELECT json_group_array(work_stable_id ORDER BY added_at DESC,work_stable_id)
                FROM collection_items WHERE collection_id=c.id) FROM collections c ORDER BY c.id")?;
            let rows=q.query_map([],|r|Ok(json!({"id":r.get::<_,u64>(0)?,"name":r.get::<_,String>(1)?,"workIds":decoded(r.get(2)?)})))?;
            Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
        }
        "collection:create" => {
            let name = name()?;
            db.execute("INSERT INTO collections(name) VALUES (?)", [name])?;
            Ok(json!({"id":db.last_insert_rowid(),"name":name,"workIds":[]}))
        }
        "collection:delete" => {
            remove(db, id()?, None)?;
            Ok(ok)
        }
        "collection:rename" => {
            let n = db.execute(
                "UPDATE collections SET name=? WHERE id=?",
                params![name()?, id()?],
            )?;
            if n == 0 {
                return Err("该列表已不存在，请刷新列表。".into());
            }
            Ok(ok)
        }
        "collection:addWorks" => {
            let collection = id()?;
            let items = p["workIds"].as_array().ok_or("缺少要收藏的作品。")?;
            let tx = db.unchecked_transaction()?;
            ensure_collection(&tx, collection)?;
            let mut added = 0;
            let mut failed = 0;
            {
                let mut insert=tx.prepare_cached(
                    "INSERT INTO collection_items VALUES (?,?,?) ON CONFLICT(collection_id,work_stable_id) DO NOTHING"
                )?;
                let stamp = now();
                for value in items {
                    match required(value, 8192) {
                        Ok(work) => {
                            added += insert.execute(params![collection, work.trim(), stamp])?
                        }
                        Err(_) => failed += 1,
                    }
                }
            }
            tx.commit()?;
            Ok(json!({"added":added,"existing":items.len()-failed-added,"failed":failed}))
        }
        "collection:addWork" => add_work(core, db, &p),
        "collection:removeWork" => {
            let work = required(&p["workId"], 8192)?.trim();
            remove(db, id()?, Some(work))?;
            Ok(ok)
        }
        _ => Err("未知列表操作。".into()),
    }
}

#[cfg(test)]
mod tests;

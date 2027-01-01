use super::{catalog, scan, Core, INVALID, MISSING, UNAVAILABLE};
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, Result as SqlResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

fn string(path: &Path) -> SqlResult<&str> {
    path.to_str()
        .ok_or_else(|| rusqlite::Error::InvalidPath(path.to_owned()))
}

pub(super) fn directories(
    db: &Connection,
    id: Option<u64>,
) -> Result<Vec<(u64, PathBuf, bool)>, String> {
    let mut query = db
        .prepare(
            "SELECT id,path,imported FROM local_comic_roots WHERE ?1 IS NULL OR id=?1 ORDER BY id",
        )
        .map_err(|_| UNAVAILABLE)?;
    let rows = query
        .query_map([id], |row| {
            Ok((
                row.get(0)?,
                PathBuf::from(row.get::<_, String>(1)?),
                row.get(2)?,
            ))
        })
        .map_err(|_| UNAVAILABLE)?;
    rows.collect::<SqlResult<_>>()
        .map_err(|_| UNAVAILABLE.into())
}

fn count(db: &Connection) -> SqlResult<usize> {
    db.query_row(
        "SELECT COUNT(DISTINCT work_id) FROM local_comic_works",
        [],
        |r| r.get(0),
    )
}

fn status(db: &Connection) -> SqlResult<Value> {
    let mut query = db.prepare_cached(
        "SELECT r.id,r.path,r.imported,count(w.work_id)
         FROM local_comic_roots r LEFT JOIN local_comic_works w ON w.root_id=r.id
         GROUP BY r.id ORDER BY r.id",
    )?;
    let roots = query
        .query_map([], |row| {
            let path: String = row.get(1)?;
            let imported: bool = row.get(2)?;
            let name = Path::new(&path)
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or(&path);
            Ok(
                json!({"id":row.get::<_,u64>(0)?, "name":name,"path": if imported {""} else {&path},
                  "workCount":row.get::<_,usize>(3)?, "imported":imported}),
            )
        })?
        .collect::<SqlResult<Vec<_>>>()?;
    Ok(json!({"roots":roots, "workCount":count(db)?}))
}

pub(super) fn roots(db: &Connection) -> Result<Value, String> {
    status(db).map_err(|_| UNAVAILABLE.into())
}

pub(super) fn remove(core: &Core, id: u64, path: &Path, imported: bool) -> Result<Value, String> {
    if imported {
        #[cfg(any(target_os = "ios", target_os = "android", test))]
        super::imports::remove(core, path)?;
        #[cfg(not(any(target_os = "ios", target_os = "android", test)))]
        return Err(INVALID.into());
    }
    let db = catalog(core)?;
    let removed = db
        .execute(
            "DELETE FROM local_comic_roots WHERE id=? AND path=?",
            params![id, path.to_str().ok_or(INVALID)?],
        )
        .map_err(|_| UNAVAILABLE)?;
    if removed != 1 {
        return Err(MISSING.into());
    }
    roots(&db)
}

pub(super) fn replace(
    core: &Core,
    path: &Path,
    imported: bool,
    works: &[scan::Work],
) -> Result<Value, String> {
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    if imported {
        super::imports::check_duplicate(core, path)?;
    }
    let mut db = catalog(core)?;
    let mut save = || -> SqlResult<Value> {
        let tx = db.transaction()?;
        let (root_id, revision) = tx.query_row(
            "INSERT INTO local_comic_roots(path,imported,revision) VALUES(?,?,1)
             ON CONFLICT(path) DO UPDATE SET revision=revision+1
             WHERE imported=excluded.imported RETURNING id,revision",
            params![string(path)?, imported],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)),
        )?;
        // Mobile's container UUID can change on upgrade. The private batch ID
        // remains stable and separates two imports with identical filenames.
        let scope = if imported {
            path.parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                .ok_or(rusqlite::Error::InvalidQuery)?
        } else {
            string(path)?
        };
        let digest = |key: &str| {
            let mut hash = Sha256::new();
            hash.update(scope);
            hash.update([0]);
            hash.update(key);
            hex::encode(hash.finalize())
        };
        let stamp = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        {
            let mut summary = tx.prepare_cached(
                "INSERT INTO local_comic_works
                 (root_id,work_id,code,title,title_from_metadata,circle,tags_json,cover,added_at)
                 VALUES (?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(root_id,work_id) DO UPDATE SET title=excluded.title,
                 title_from_metadata=excluded.title_from_metadata,circle=excluded.circle,
                 tags_json=excluded.tags_json,cover=excluded.cover",
            )?;
            // Keep unchanged gateway grants stable. Replaced files get a new
            // random-access handle without changing the edition's playback ID.
            let mut item = tx.prepare_cached(
                "INSERT OR REPLACE INTO local_comic_files
                 (id,root_id,work_id,path,relative_path,kind,edition,size_bytes,modified_ms,media_id,revision,sort_order)
                 VALUES ((SELECT id FROM local_comic_files WHERE root_id=?1 AND work_id=?2 AND path=?3
                           AND size_bytes=?7 AND modified_ms=?8),
                         ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)"
            )?;
            for work in works {
                let key = work
                    .code
                    .clone()
                    .unwrap_or_else(|| format!("local-{}", digest(&work.key)));
                let id = format!("voice-comic:local:work:voice-comic:{key}");
                summary.execute(params![
                    root_id,
                    id,
                    work.code,
                    work.title,
                    work.title_from_metadata,
                    work.circle,
                    json!(work.tags).to_string(),
                    work.cover,
                    stamp
                ])?;
                for (order, file) in work.files.iter().enumerate() {
                    let relative = Path::new(&file.relative_path);
                    if relative.as_os_str().is_empty()
                        || !relative
                            .components()
                            .all(|c| matches!(c, Component::Normal(_)))
                    {
                        return Err(rusqlite::Error::InvalidPath(relative.to_owned()));
                    }
                    let media = format!(
                        "voice-comic:local:media:voice-comic-file-{}",
                        digest(&file.relative_path)
                    );
                    item.execute(params![
                        root_id,
                        id,
                        string(&path.join(relative))?,
                        file.relative_path,
                        file.kind,
                        file.edition,
                        file.size_bytes,
                        file.modified_ms,
                        media,
                        revision,
                        order
                    ])?;
                }
            }
        }
        tx.execute(
            "DELETE FROM local_comic_files WHERE root_id=? AND revision<>?",
            params![root_id, revision],
        )?;
        tx.execute(
            "DELETE FROM local_comic_works AS w WHERE root_id=? AND NOT EXISTS
             (SELECT 1 FROM local_comic_files f WHERE f.root_id=w.root_id AND f.work_id=w.work_id)",
            [root_id],
        )?;
        let result = status(&tx)?;
        tx.commit()?;
        Ok(result)
    };
    save().map_err(|_| UNAVAILABLE.into())
}

fn ids(db: &Connection, after: &str, limit: i64) -> SqlResult<Vec<String>> {
    let mut stmt = db.prepare_cached(
        "SELECT DISTINCT work_id FROM local_comic_works WHERE work_id>? ORDER BY work_id LIMIT ?",
    )?;
    let rows = stmt.query_map(params![after, limit], |row| row.get(0))?;
    rows.collect()
}

pub(super) fn page(
    db: &Connection,
    limit: usize,
    cursor: Option<&str>,
) -> Result<(Vec<String>, Option<String>, usize), String> {
    if cursor.is_some_and(|id| id.len() > 256 || !id.starts_with("voice-comic:local:work:")) {
        return Err(INVALID.into());
    }
    let total = count(db).map_err(|_| UNAVAILABLE)?;
    let mut items = ids(db, cursor.unwrap_or(""), (limit + 1) as i64).map_err(|_| UNAVAILABLE)?;
    let next = if items.len() > limit {
        items.pop();
        items.last().cloned()
    } else {
        None
    };
    Ok((items, next, total))
}

// Build a compact search index in bounded batches. Do not retain a full
// second copy of all media, subtitles and gateway URLs while searching.
pub(super) fn index(core: &Core, db: &Connection) -> Result<Vec<Value>, String> {
    let selected = ids(db, "", -1).map_err(|_| UNAVAILABLE)?;
    let mut index = Vec::with_capacity(selected.len());
    for group in selected.chunks(60) {
        for row in works(core, db, Some(group))? {
            index.push(super::super::pages::index_entry(&row)?);
        }
    }
    Ok(index)
}

pub(crate) fn works(
    core: &Core,
    db: &Connection,
    selected: Option<&[String]>,
) -> Result<Vec<Value>, String> {
    let all;
    let selected = match selected {
        Some(ids) => ids,
        None => {
            all = ids(db, "", -1).map_err(|_| UNAVAILABLE)?;
            &all
        }
    };
    let mut rows = super::summary::load(core, db, selected).map_err(|_| UNAVAILABLE)?;
    let _ = super::enrich::apply(core, db, &mut rows);
    Ok(rows)
}

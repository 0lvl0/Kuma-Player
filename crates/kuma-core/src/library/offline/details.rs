//! Only durable display fields belong to the independent offline album.
//! Never retain raw server responses, paths, signed URLs or account state.
use super::*;

pub(super) async fn fetch(core: &Arc<Core>, root: u64, scope: &str, work: &str) -> Option<Value> {
    tokio::time::timeout(
        Duration::from_secs(4),
        kikoeru::offline_detail(core, root, scope, work),
    )
    .await
    .ok()
    .flatten()
}

pub(super) fn merge(fields: &mut Value, work: &Value) {
    let meta = &work["metadataJson"];
    for key in [
        "circle",
        "release",
        "workType",
        "work_type",
        "work_type_string",
    ] {
        if let Ok(text) = required(&meta[key], 2048) {
            fields[key] = json!(text.trim());
        }
    }
    for key in ["genres", "voiceActors"] {
        let names: Vec<_> = meta[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|name| required(name, 2048).ok().map(str::trim))
            .collect();
        if !names.is_empty() {
            fields[key] = json!(names);
        }
    }
    // Older NAS detail responses may carry only "duration". Match the
    // seconds/milliseconds convention used by getWorkTiming on the card.
    let millis = ["totalDurationMs", "durationMs"]
        .iter()
        .filter_map(|k| meta[*k].as_f64())
        .find(|n| *n > 0.)
        .or_else(|| meta["durationSeconds"].as_f64().map(|s| s * 1000.))
        .or_else(|| {
            meta["duration"]
                .as_f64()
                .map(|n| if n > 864_000. { n } else { n * 1000. })
        });
    if let Some(ms) = millis.filter(|n| *n > 0. && *n <= 9_007_199_254_740_991.) {
        fields["durationMs"] = json!(ms.round() as u64);
    }
    if work["metadataPending"] != true
        && (meta["provider"] == "kikoeru"
            || fields.as_object().is_some_and(|data| !data.is_empty()))
    {
        fields["offlineMetadata"] = json!(true);
    }
}

// Sum the full directory only if every playable entry has a known length.
// A selection of tracks is never the duration of the whole work.
pub(super) fn duration(manifest: &Value) -> Option<u64> {
    manifest["mediaFiles"]
        .as_array()?
        .iter()
        .filter(|f| f["type"] == "audio" || f["type"] == "video")
        .try_fold(0u64, |sum, f| {
            sum.checked_add(f["durationMs"].as_u64().filter(|ms| *ms > 0)?)
        })
        .filter(|ms| *ms > 0 && *ms <= 9_007_199_254_740_991)
}

pub(super) fn save(db: &Connection, row: u64, language: &Value, fields: &Value) -> Fallible<()> {
    let language = required(language, 64).ok().filter(|s| *s != "unknown");
    db.execute(
        "UPDATE works SET language=coalesce(?1,language),
         metadata_json=json_patch(coalesce(metadata_json,'{}'),
           CASE WHEN json_extract(metadata_json,'$.localGenresOverride')=1
             THEN json_remove(?2,'$.genres') ELSE ?2 END)
         WHERE id=?3",
        params![language, fields.to_string(), row],
    )?;
    Ok(())
}

struct Pending {
    row: u64,
    root: u64,
    scope: String,
    work: String,
}

// Older albums only have an opaque local ID. Reconstruct the exact mapping
// from the saved resource grants, never from a title or an RJ code.
fn pending(db: &Connection) -> Fallible<Vec<Pending>> {
    let mut albums = db
        .prepare(
            "SELECT w.stable_id,w.id FROM works w JOIN offline_roots o ON o.root_id=w.root_id
         JOIN readable_local_roots r ON r.id=w.root_id
         WHERE json_extract(w.metadata_json,'$.offlineMetadata') IS NOT 1",
        )?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let mut result = vec![];
    let mut query = db.prepare("SELECT DISTINCT work_id FROM kikoeru_resources WHERE scope=?")?;
    for (root, scope) in kikoeru::playback_scopes_in(db)? {
        if albums.is_empty() {
            break;
        }
        for work in query.query_map([&scope], |row| row.get::<_, String>(0))? {
            let work = work?;
            if let Some(row) = albums.remove(&local_id(&scope, &work)) {
                result.push(Pending {
                    row,
                    root,
                    scope: scope.clone(),
                    work,
                });
                if albums.is_empty() {
                    break;
                }
            }
        }
    }
    Ok(result)
}

async fn repair_one(core: &Arc<Core>, item: Pending) -> Option<Value> {
    let Pending {
        row,
        root,
        scope,
        work,
    } = item;
    let remote = fetch(core, root, &scope, &work).await?;
    let mut fields = json!({});
    merge(&mut fields, &remote);
    with_catalog(core, move |_, db| {
        // The account may have changed, the album may have been removed, or
        // a newer download may have saved better information during the read.
        if kikoeru::playback_scopes_in(db)?.get(&root) != Some(&scope) {
            return Ok(None);
        }
        let stable = local_id(&scope, &work);
        let current: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM works w JOIN offline_roots o ON o.root_id=w.root_id
             JOIN readable_local_roots r ON r.id=w.root_id WHERE w.id=? AND w.stable_id=?
             AND json_extract(w.metadata_json,'$.offlineMetadata') IS NOT 1)",
            params![row,stable], |r| r.get(0),
        )?;
        if !current { return Ok(None); }
        save(db, row, &remote["language"], &fields)?;
        Ok(Some(db.query_row("SELECT language,metadata_json FROM works WHERE id=?", [row], |r| {
            Ok(json!({"id":stable,"language":r.get::<_,String>(0)?,"metadataJson":decoded(r.get(1)?)}))
        })?))
    }).await.ok().flatten()
}

pub(super) async fn repair(core: &Arc<Core>) -> Fallible<Value> {
    use futures_util::{stream, StreamExt};
    let items = with_catalog(core, |_, db| pending(db)).await?;
    let updates = stream::iter(items)
        .map(|item| repair_one(core, item))
        .buffer_unordered(3)
        .filter_map(std::future::ready)
        .collect()
        .await;
    Ok(Value::Array(updates))
}

use super::*;
use rusqlite::Row;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::LazyLock};

#[derive(Default, Serialize, Deserialize)]
pub(super) struct IndexedFile {
    pub kind: String,
    pub path: String,
    pub relative: String,
    pub size: u64,
    pub duration: Option<u64>,
    pub remote_id: Option<String>,
    pub stream: Option<String>,
    // Always refreshed from the live directory, never from the manifest cache.
    #[serde(skip)]
    pub identity: Option<String>,
}

pub(super) struct Entry<'a> {
    pub id: &'a str,
    pub root: u64,
    pub base: &'a str,
    pub title: Option<&'a str>,
    pub kind: &'a str,
    pub language: &'a str,
    pub rj: Option<&'a str>,
    pub cover: Option<&'a str>,
    pub remote: Option<&'a Value>,
    pub files: &'a [IndexedFile],
}

// Only an identical local manifest can bypass a rewrite. Do not incorporate
// transient duration/progress, metadata edits or a session's proxy URLs.
fn local_digest(entry: &Entry<'_>) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(entry.base);
    hash.update([0]);
    for file in entry.files {
        hash.update(file.path.as_bytes());
        hash.update([0]);
        hash.update(file.relative.as_bytes());
        hash.update([0]);
        hash.update(file.kind.as_bytes());
        hash.update(file.size.to_le_bytes());
    }
    hash.finalize().into()
}

// Remote paths can change independently during signed-link refresh or server
// rebinding. Compare the ordered rows in the current transaction, including
// complete URLs. Retain durations learned from playback if the server omits them.
fn remote_files_match(db: &Connection, work: u64, files: &[IndexedFile]) -> Fallible<bool> {
    let mut query = db.prepare_cached(
        "SELECT sort_order,type,path,relative_path,size_bytes,duration_ms,remote_id,stream_url
         FROM media_files WHERE work_id=?1 AND EXISTS(SELECT 1 FROM file_search WHERE work_id=?1)
         ORDER BY sort_order",
    )?;
    let mut rows = query.query([work])?;
    for (order, file) in files.iter().enumerate() {
        let Some(row) = rows.next()? else {
            return Ok(false);
        };
        if row.get::<_, usize>(0)? != order
            || row.get_ref(1)?.as_str()? != file.kind
            || row.get_ref(2)?.as_str()? != file.path
            || row.get_ref(3)?.as_str()? != file.relative
            || row.get::<_, u64>(4)? != file.size
            || (file.duration.unwrap_or_default() > 0
                && row.get::<_, Option<u64>>(5)? != file.duration)
            || row.get_ref(6)?.as_str_or_null()? != file.remote_id.as_deref()
            || row.get_ref(7)?.as_str_or_null()? != file.stream.as_deref()
        {
            return Ok(false);
        }
    }
    Ok(rows.next()?.is_none())
}

pub(super) fn store(db: &Connection, entry: Entry<'_>, mark_played: bool) -> Fallible<u64> {
    let digest = entry.remote.is_none().then(|| local_digest(&entry));
    let mut downloaded_cover = None;
    if let Some(hash) = &digest {
        let mut existing = db.prepare_cached(
            "SELECT w.id,w.cover_path,w.metadata_json IS NOT NULL,s.digest IS ?3,w.work_path
             FROM works w LEFT JOIN file_search s ON w.id=s.work_id
             JOIN library_roots r ON r.id=w.root_id
             WHERE w.stable_id=?1 AND w.root_id=?2 AND r.status!='removed'
               AND w.source_type='local'",
        )?;
        if let Some((id, cover, has_metadata, unchanged, previous_base)) = existing
            .query_row(params![entry.id, entry.root, hash.as_slice()], |row| {
                Ok((
                    row.get::<_, u64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, bool>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .optional()?
        {
            // Manual edits also set metadata_json. Only artwork outside the
            // indexed folder can be a separate metadata download.
            if has_metadata
                && cover
                    .as_deref()
                    .is_some_and(|p| !Path::new(p).starts_with(&previous_base))
            {
                downloaded_cover = cover;
            } else if unchanged && cover.as_deref() != entry.cover {
                // Older builds could store a stale local cover with a fresh digest.
                db.execute(
                    "UPDATE works SET cover_path=? WHERE id=?",
                    params![entry.cover, id],
                )?;
            }
            if unchanged {
                return Ok(id);
            }
        }
    }
    let mut audio = 0;
    let mut video = 0;
    let mut image = 0;
    let mut subs = false;
    for f in entry.files {
        match f.kind.as_str() {
            "audio" => audio += 1,
            "video" => video += 1,
            "image" => image += 1,
            "subtitle" => subs = true,
            _ => return Err("媒体类型无效。".into()),
        }
    }
    let source = if entry.remote.is_some() {
        "kikoeru"
    } else {
        "local"
    };
    let metadata = entry.remote.map(|v| v["metadataJson"].to_string());
    let creator = entry.remote.and_then(|v| v["creator"].as_str());
    let external = entry.remote.and_then(|v| v["externalId"].as_str());
    // Indexing a queued album must not create or bump a playback history
    // entry. The upsert below preserves an existing stamp in this case.
    let stamp = mark_played.then(now);
    let id=db.prepare_cached("INSERT INTO works(stable_id,root_id,source_type,work_kind,work_path,language,
      external_id,rj_code,title,creator,cover_path,metadata_json,audio_count,video_count,image_count,has_subtitles,last_played_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17
      WHERE EXISTS(SELECT 1 FROM library_roots WHERE id=?2 AND status!='removed')
      ON CONFLICT(stable_id) DO UPDATE SET
        work_path=excluded.work_path,language=excluded.language,external_id=excluded.external_id,
        rj_code=excluded.rj_code,audio_count=excluded.audio_count,video_count=excluded.video_count,
        image_count=excluded.image_count,has_subtitles=excluded.has_subtitles,
        title=CASE WHEN ?3='local' AND works.metadata_json IS NOT NULL THEN works.title ELSE excluded.title END,
        creator=CASE WHEN ?3='local' THEN works.creator ELSE excluded.creator END,
        cover_path=excluded.cover_path,
        metadata_json=coalesce(excluded.metadata_json,works.metadata_json),
        last_played_at=coalesce(excluded.last_played_at,works.last_played_at)
      WHERE works.root_id=excluded.root_id RETURNING id")?.query_row(
      params![entry.id,entry.root,source,entry.kind,entry.base,entry.language,external,entry.rj,entry.title,
          creator,downloaded_cover.as_deref().or(entry.cover),metadata,audio,video,image,subs,stamp], |r|r.get::<_,u64>(0))?;
    // Keep the history and metadata upsert above even for a track change
    // in the same album. The saved progress already belongs to these rows.
    if entry.remote.is_some() && remote_files_match(db, id, entry.files)? {
        return Ok(id);
    }
    db.execute("DELETE FROM media_files WHERE work_id=?", [id])?;
    let mut insert=db.prepare_cached("INSERT INTO media_files
         (work_id,sort_order,type,path,relative_path,size_bytes,duration_ms,remote_id,stream_url) VALUES(?,?,?,?,?,?,?,?,?)")?;
    for (i, f) in entry.files.iter().enumerate() {
        insert.execute(params![
            id,
            i,
            f.kind,
            f.path,
            f.relative,
            f.size,
            f.duration,
            f.remote_id,
            f.stream
        ])?;
    }
    let names = entry
        .files
        .iter()
        .filter(|f| f.kind != "subtitle")
        .map(|f| f.relative.as_str())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    db.prepare_cached("INSERT OR REPLACE INTO file_search(work_id,names,digest) VALUES(?,?,?)")?
        .execute(params![id, names, digest.as_ref().map(|b| b.as_slice())])?;
    playback::progress(db, id)?;
    Ok(id)
}

pub(super) fn card(core: &Core, r: &Row<'_>) -> rusqlite::Result<Value> {
    let source = r.get::<_, String>("source_type")?;
    let work = r.get::<_, u64>("id")?;
    let remote = source == "kikoeru";
    let cover = r.get::<_, Option<String>>("cover_path")?.map(|c| {
        if remote {
            c
        } else {
            core.media.indexed(work, None, &c)
        }
    });
    let mut result = json!({
        "id":r.get::<_,String>("stable_id")?, "sourceType":source,
        "externalId":r.get::<_,Option<String>>("external_id")?, "rjCode":r.get::<_,Option<String>>("rj_code")?,
        "workKind":r.get::<_,String>("work_kind")?, "language":r.get::<_,String>("language")?,
        "creator":r.get::<_,Option<String>>("creator")?, "title":r.get::<_,Option<String>>("title")?,
        "coverPath":cover,"rootPaths":[r.get::<_,String>("work_path")?],
        "audioCount":r.get::<_,u64>("audio_count")?, "videoCount":r.get::<_,u64>("video_count")?,
        "imageCount":r.get::<_,u64>("image_count")?, "hasSubtitles":r.get::<_,bool>("has_subtitles")?,
        "progress":r.get::<_,f64>("progress")?, "lastPlayedAt":r.get::<_,Option<String>>("last_played_at")?,
        "filesDeferred":true, "mediaFiles":[], "subtitleFiles":[], "metadataJson":decoded(r.get("metadata_json")?)
    });
    if remote {
        result["hasRemoteMedia"] = json!(true);
    }
    if let Some(track) = r.get::<_, Option<String>>("last_track")? {
        result["lastPlayedRelativePath"] = json!(track);
    }
    Ok(result)
}

pub(super) fn single(core: &Core, db: &Connection, id: u64) -> Fallible<Value> {
    Ok(db.query_row("SELECT * FROM works WHERE id=?", [id], |r| card(core, r))?)
}

pub(super) fn list(core: &Core, db: &Connection) -> Fallible<Value> {
    let mut query = db.prepare(
        "SELECT w.* FROM works w JOIN library_roots r ON r.id=w.root_id
        WHERE r.status!='removed' ORDER BY coalesce(w.rj_code,w.title,w.stable_id),w.id",
    )?;
    let rows = query.query_map([], |r| card(core, r))?;
    Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
}

// The mobile launch screen needs history, not the entire local index. Match
// the existing recent filter, including partially played works without a date.
pub(super) fn recent(core: &Core, db: &Connection) -> Fallible<Value> {
    let mut q = db.prepare_cached(
        "SELECT w.* FROM works w JOIN library_roots r ON r.id=w.root_id
         WHERE r.status!='removed' AND (w.progress>0 OR trim(w.last_played_at)!='')
         ORDER BY w.last_played_at DESC, w.id",
    )?;
    let rows = q.query_map([], |r| card(core, r))?;
    Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
}

// A WebView may be recreated while the decoder is still live. Resolve only
// the referenced works and their current manifests in one bounded IPC call.
// Never hold a database lock across different batches or through URL remapping.
pub(super) fn queue_works(core: &Core, db: &Connection, ids: &Value) -> Fallible<Value> {
    let batch = ids
        .as_array()
        .filter(|v| v.len() <= 32)
        .ok_or("无效的队列作品批次。")?;
    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::with_capacity(batch.len());
    let mut lookup = db.prepare_cached(
        "SELECT w.* FROM works w JOIN library_roots r ON r.id=w.root_id
         WHERE w.stable_id=? AND r.status!='removed'
           AND r.id NOT IN (SELECT root_id FROM local_source_conflicts)",
    )?;
    for id in batch {
        let id = required(id, 8192)?;
        if !seen.insert(id) {
            continue;
        }
        let Some(mut work) = lookup.query_row([id], |r| card(core, r)).optional()? else {
            continue;
        };
        let mut files = detail(core, db, id)?;
        work["mediaFiles"] = files["mediaFiles"].take();
        work["subtitleFiles"] = files["subtitleFiles"].take();
        work["filesDeferred"] = Value::Bool(false);
        entries.push(work);
    }
    Ok(Value::Array(entries))
}

pub(super) fn detail(core: &Core, db: &Connection, stable: &str) -> Fallible<Value> {
    let (id,remote,conflict)=db.query_row("SELECT w.id,w.source_type='kikoeru',r.id IN (SELECT root_id FROM local_source_conflicts)
         FROM works w JOIN library_roots r ON r.id=w.root_id
         WHERE w.stable_id=? AND r.status!='removed'",[stable],|r|Ok((r.get::<_,u64>(0)?,r.get::<_,bool>(1)?,r.get::<_,bool>(2)?)))
        .optional()?.ok_or("作品已移除，请刷新资料库。")?;
    if conflict {
        return Err(identity::CHANGED.into());
    }
    let mut q = db.prepare("SELECT * FROM media_files WHERE work_id=? ORDER BY sort_order")?;
    let mut rows = q.query([id])?;
    let is_offline = stable.starts_with("local:offline:");
    let mut media = Vec::new();
    let mut subs = Vec::new();
    while let Some(row) = rows.next()? {
        let path = row.get::<_, String>("path")?;
        let size = row.get::<_, u64>("size_bytes")?;
        // Keep broken downloads in the manager for removal or retry, but
        // never issue playback URLs or match subtitles for them.
        if is_offline && !offline::present(&path, size) {
            continue;
        }
        let url = if remote {
            path.clone()
        } else {
            core.media.indexed(id, Some(row.get("sort_order")?), &path)
        };
        let mut item =
            json!({"path":path,"url":url,"relativePath":row.get::<_,String>("relative_path")?});
        // Offline media IDs are only for matching the original server file.
        // Keep the downloaded album's local queue and progress identity.
        if let Some(id) = row
            .get::<_, Option<String>>("remote_id")?
            .filter(|_| !is_offline)
        {
            item["id"] = json!(id);
        }
        let kind = row.get::<_, String>("type")?;
        if kind == "subtitle" {
            subs.push(item);
            continue;
        }
        item["type"] = json!(kind);
        item["durationMs"] = json!(row.get::<_, Option<u64>>("duration_ms")?);
        item["sizeBytes"] = json!(size);
        if let Some(url) = row.get::<_, Option<String>>("stream_url")? {
            item["streamUrl"] = json!(url);
        }
        media.push(item);
    }
    let matches = SubtitleIndex::new(&subs);
    for file in &mut media {
        file["matchedSubtitle"] = if file["type"] == "image" {
            Value::Null
        } else {
            matches
                .find(file["relativePath"].as_str().unwrap_or_default())
                .cloned()
                .unwrap_or_default()
        };
    }
    Ok(json!({"mediaFiles":media,"subtitleFiles":subs}))
}

fn ensure_search_index(db: &Connection) -> Fallible<()> {
    // Build 1 has no search index. Populate missing rows on the first file
    // search, never as a side effect of opening the app. Match literal % and _.
    let tx = db.unchecked_transaction()?;
    {
        let mut missing = tx.prepare_cached(
            "SELECT w.id FROM works w LEFT JOIN file_search s ON s.work_id=w.id
             WHERE s.work_id IS NULL",
        )?;
        let ids = missing
            .query_map([], |r| r.get::<_, u64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if !ids.is_empty() {
            let mut names = tx.prepare_cached(
                "SELECT coalesce(group_concat(relative_path, ' ' ORDER BY sort_order),'')
                FROM media_files WHERE work_id=? AND type!='subtitle'",
            )?;
            let mut write =
                tx.prepare_cached("INSERT INTO file_search(work_id,names) VALUES (?,?)")?;
            for id in ids {
                let value: String = names.query_row([id], |r| r.get(0))?;
                write.execute(params![id, value.to_lowercase()])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

// A keyword can also match metadata in the renderer. Return the individual
// file hits in one pass over the index, without loading any work manifests.
fn search_terms(db: &Connection, terms: &[Value]) -> Fallible<Value> {
    let mut remaining = 8192;
    let terms = terms
        .iter()
        .map(|value| {
            let word = required(value, remaining)?;
            remaining -= word.len();
            Ok(word.trim().to_lowercase())
        })
        .collect::<Fallible<Vec<_>>>()?;
    if terms.is_empty() {
        return Ok(json!([]));
    }
    ensure_search_index(db)?;
    let mut query = db.prepare_cached(
        "SELECT w.stable_id, s.work_id, s.names FROM file_search s
         JOIN works w ON s.work_id=w.id JOIN library_roots r ON r.id=w.root_id
         WHERE r.status!='removed'",
    )?;
    // Only matching works need an audio label. Never send absolute paths,
    // playback URLs, subtitles or the entire list of files over IPC.
    let mut audio = db.prepare_cached(
        "SELECT relative_path FROM media_files
         WHERE work_id=? AND type='audio' ORDER BY sort_order",
    )?;
    let mut rows = query.query([])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let names = row.get_ref(2)?.as_str()?;
        let mut hits: Vec<(usize, Option<String>)> = terms
            .iter()
            .enumerate()
            .filter(|(_, term)| names.contains(term.as_str()))
            .map(|(index, _)| (index, None))
            .collect();
        if hits.is_empty() {
            continue;
        }
        let mut files = audio.query([row.get::<_, u64>(1)?])?;
        while let Some(file) = files.next()? {
            let path = file.get_ref(0)?.as_str()?;
            let lower = path.to_lowercase();
            for (index, label) in &mut hits {
                if label.is_none() && lower.contains(&terms[*index]) {
                    *label = Some(path.rsplit(['/', '\\']).next().unwrap_or(path).to_owned());
                }
            }
            if hits.iter().all(|(_, label)| label.is_some()) {
                break;
            }
        }
        result.push((row.get::<_, String>(0)?, hits));
    }
    Ok(json!(result))
}

pub(super) fn search(db: &Connection, term: &Value) -> Fallible<Value> {
    if let Some(terms) = term["terms"].as_array() {
        return search_terms(db, terms);
    }
    let Ok(term) = required(term, 8192) else {
        return Ok(json!([]));
    };
    let term = term.trim().to_lowercase();
    ensure_search_index(db)?;
    let mut query = db.prepare_cached(
        "SELECT w.stable_id FROM file_search s JOIN works w ON s.work_id=w.id
         JOIN library_roots r ON r.id=w.root_id
         WHERE instr(s.names,?1)>0 AND r.status!='removed'",
    )?;
    let items = query.query_map([term], |row| row.get::<_, String>(0))?;
    Ok(json!(items.collect::<rusqlite::Result<Vec<_>>>()?))
}

fn parts(path: &str) -> (&str, &str) {
    let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
    (dir, name.rsplit_once('.').map_or(name, |v| v.0))
}

fn track(name: &str) -> Option<u64> {
    static NUMBER: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)^(?:Track\s*)?(?:T\s*)?0*([0-9]+)").unwrap());
    NUMBER.captures(name)?.get(1)?.as_str().parse().ok()
}

// A language label can hide the track number from track(). Only allow
// extra leading zeroes, never a partial number such as 01 inside 101.
fn contains_stem(name: &str, stem: &str) -> bool {
    let digit = |c: char| c.is_ascii_digit();
    !stem.is_empty()
        && name.match_indices(stem).any(|(start, _)| {
            let right = &name[start + stem.len()..];
            // Adding digits changes the trailing number, except for 0 -> 00.
            if stem.ends_with(digit)
                && right.starts_with(digit)
                && (stem.trim_end_matches('0').ends_with(digit)
                    || right.trim_start_matches('0').starts_with(digit))
            {
                return false;
            }
            !stem.starts_with(digit) || !name[..start].trim_end_matches('0').ends_with(digit)
        })
}

#[derive(Default)]
struct SubFolder<'a> {
    exact: HashMap<String, &'a Value>,
    track: HashMap<u64, &'a Value>,
    ordered: Vec<(String, &'a Value)>,
}

/// Build once per requested directory. Preserve the first match in catalog order
/// for each of the four matching rules, including ambiguous bilingual subtitles.
#[derive(Default)]
pub(crate) struct SubtitleIndex<'a> {
    directories: HashMap<String, SubFolder<'a>>,
    by_name: HashMap<String, &'a Value>,
}

impl<'a> SubtitleIndex<'a> {
    pub(crate) fn new(subtitles: &'a [Value]) -> Self {
        let mut index = Self::default();
        for sub in subtitles {
            let Some(path) = sub["relativePath"].as_str() else {
                continue;
            };
            let normalized = path.replace('\\', "/");
            let (dir, stem) = parts(&normalized);
            let folder = index.directories.entry(dir.to_owned()).or_default();
            folder.exact.entry(stem.to_owned()).or_insert(sub);
            if let Some(num) = track(stem) {
                folder.track.entry(num).or_insert(sub);
            }
            folder.ordered.push((stem.to_owned(), sub));
            index.by_name.entry(stem.to_owned()).or_insert(sub);
        }
        index
    }

    pub(crate) fn find(&self, relative_path: &str) -> Option<&'a Value> {
        if self.directories.is_empty() {
            return None;
        }
        let normalized = relative_path.replace('\\', "/");
        let (dir, name) = parts(&normalized);
        if let Some(folder) = self.directories.get(dir) {
            if let Some(sub) = folder.exact.get(name) {
                return Some(*sub);
            }
            let number = track(name);
            if let Some(sub) = number.and_then(|n| folder.track.get(&n)) {
                return Some(*sub);
            }
            // Equal track numbers matched above. Don't let Track1 match Track10.
            if let Some((_, sub)) = folder.ordered.iter().find(|(stem, _)| {
                (contains_stem(stem, name) || contains_stem(name, stem))
                    && (number.is_none() || track(stem).is_none())
            }) {
                return Some(*sub);
            }
        }
        self.by_name.get(name).copied()
    }
}

pub fn match_subtitle<'a>(relative_path: &str, subtitles: &'a [Value]) -> Option<&'a Value> {
    SubtitleIndex::new(subtitles).find(relative_path)
}

pub(super) fn map_urls(v: &mut Value, map: impl Fn(&str) -> String + Copy) {
    match v {
        Value::String(s) if s.starts_with("http://") || s.starts_with("https://") => *s = map(s),
        Value::Object(obj) => {
            for child in obj.values_mut() {
                map_urls(child, map);
            }
        }
        Value::Array(arr) => {
            for child in arr {
                map_urls(child, map);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod subtitle_tests {
    use super::*;

    #[test]
    fn conflicting_track_numbers_never_match_by_substring() {
        let files = [
            "CD/Track10.srt",
            "字幕/Track1.lrc",
            "CD/1.srt",
            "字幕/11.zh.srt",
        ]
        .map(|path| json!({"relativePath": path}));
        let index = SubtitleIndex::new(&files);
        assert_eq!(index.find("CD/11.mp3"), None);
        assert_eq!(index.find("CD/Track1.wav"), Some(&files[2]));
        assert_eq!(index.find("CD/Track10.wav"), Some(&files[0]));
        let fallback = SubtitleIndex::new(&files[..2]);
        assert_eq!(fallback.find("CD\\Track1.wav"), Some(&files[1]));
    }

    #[test]
    fn partial_matches_require_whole_numbers_even_with_language_labels() {
        for (audio, wrong, local) in [
            ("Track1", "[日文]Track10", "[日文]Track1.zh"),
            ("01", "【中文】101", "【中文】0001.zh"),
            ("【中文】101", "01", "101"),
            ("章节1", "章节11", "章节1.译文"),
            ("001", "【中文】1001", "Track 1.zh"),
            ("00", "[日文]001", "[日文]000"),
            ("Track0", "[译]Track01", "[译]Track00"),
        ] {
            let files = [
                format!("CD/{wrong}.srt"),
                format!("字幕/{audio}.lrc"),
                format!("CD/{local}.vtt"),
            ]
            .map(|path| json!({"relativePath": path}));
            let path = format!("CD/{audio}.wav");
            assert_eq!(match_subtitle(&path, &files[..1]), None, "{audio}");
            assert_eq!(
                match_subtitle(&path, &files[..2]),
                Some(&files[1]),
                "{audio}"
            );
            assert_eq!(match_subtitle(&path, &files), Some(&files[2]), "{audio}");
        }
    }
}

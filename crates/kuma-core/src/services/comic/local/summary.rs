//! Merge contributions when reading. Removing a root then removes only its
//! editions and metadata, without having to rescan any of the other drives.
use crate::{library::SubtitleIndex, Core};
use rusqlite::{params, Connection, Result as SqlResult, Statement};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Default)]
struct Work {
    title: String,
    title_from_metadata: bool,
    circle: Option<String>,
    code: Option<String>,
    tags: Vec<String>,
    added_at: String,
    cover: Option<String>,
    media: Vec<Value>,
    subtitles: Vec<Value>,
    editions: serde_json::Map<String, Value>,
    images: usize,
    audios: usize,
}

impl Work {
    fn files(
        &mut self,
        core: &Core,
        stmt: &mut Statement,
        root: u64,
        id: &str,
        cover: Option<&str>,
    ) -> SqlResult<()> {
        let mut rows = stmt.query(params![root, id])?;
        let first_media = self.media.len();
        let first_subtitle = self.subtitles.len();
        while let Some(row) = rows.next()? {
            let media_id: String = row.get("media_id")?;
            let path: String = row.get("path")?;
            let relative: String = row.get("relative_path")?;
            let kind: String = row.get("kind")?;
            let url = core.media.comic(row.get("id")?, &path);
            let mut item = json!({"id":media_id,"path":media_id,"relativePath":relative,"url":url});
            match kind.as_str() {
                "subtitle" => {
                    self.subtitles.push(item);
                    continue;
                }
                "image" => {
                    if self.cover.is_none() && cover == Some(relative.as_str()) {
                        self.cover = Some(url);
                    }
                    self.images += 1;
                }
                "audio" => self.audios += 1,
                "video" => {
                    self.editions
                        .insert(media_id, json!(row.get::<_, String>("edition")?));
                }
                _ => continue,
            }
            item["type"] = Value::String(kind);
            item["sizeBytes"] = json!(row.get::<_, u64>("size_bytes")?);
            // A damaged position is not evidence that the edition is unusable.
            let duration = row
                .get_ref("duration_ms")?
                .as_i64()
                .ok()
                .and_then(|n| u64::try_from(n).ok())
                .filter(|&n| n > 0);
            item["durationMs"] = json!(duration);
            item["streamUrl"] = Value::Null;
            self.media.push(item);
        }
        // Same relative names in two roots must never share subtitles.
        let matches = SubtitleIndex::new(&self.subtitles[first_subtitle..]);
        for file in &mut self.media[first_media..] {
            if file["type"] != "image" {
                file["matchedSubtitle"] = matches
                    .find(file["relativePath"].as_str().unwrap_or_default())
                    .cloned()
                    .unwrap_or_default();
            }
        }
        Ok(())
    }

    fn finish(self, id: &str) -> Value {
        let mut work = json!({
            "id":id, "sourceType":"manual", "externalId":self.code,"rjCode":self.code,
            "title":self.title,"creator":self.circle,"coverPath":self.cover,
            "workKind":"folder","language":"unknown","rootPaths":[],
            "videoCount":self.editions.len(),"audioCount":self.audios,"imageCount":self.images,
            "hasSubtitles":!self.subtitles.is_empty(), "progress":0,"lastPlayedAt":null,
            "metadataJson":{
                "provider":"voice-comic","voiceComicSourceId":"local",
                "voiceComicBackendWorkId":id.trim_start_matches("voice-comic:local:work:"),
                "localTitleFromMetadata":self.title_from_metadata,
                "product_id":self.code, "circle":self.circle,"tags":self.tags,
                "created_at":self.added_at, "voiceComicDurationsMs":{}
            }
        });
        work["mediaFiles"] = Value::Array(self.media);
        work["subtitleFiles"] = Value::Array(self.subtitles);
        work["metadataJson"]["voiceComicEditions"] = Value::Object(self.editions);
        work
    }
}

pub(super) fn load(core: &Core, db: &Connection, ids: &[String]) -> SqlResult<Vec<Value>> {
    let mut entries = db.prepare_cached(
        "SELECT root_id,code,title,title_from_metadata,circle,tags_json,added_at,cover
         FROM local_comic_works WHERE work_id=? ORDER BY root_id",
    )?;
    let mut files = db.prepare_cached(
        "SELECT f.id,f.path,f.relative_path,f.media_id,f.kind,f.edition,f.size_bytes,p.duration_ms
         FROM local_comic_files f LEFT JOIN playback_positions p ON p.file_path=f.media_id
         WHERE f.root_id=? AND f.work_id=? ORDER BY f.sort_order",
    )?;
    let mut result = Vec::with_capacity(ids.len());
    for id in ids {
        let mut work = Work::default();
        let mut seen_tags = HashSet::new();
        let mut roots = entries.query([id])?;
        while let Some(row) = roots.next()? {
            work.code = row.get("code")?;
            let title: String = row.get("title")?;
            let authored: bool = row.get("title_from_metadata")?;
            if work.title.is_empty()
                || !work.title_from_metadata
                    && (authored || work.code.as_ref() == Some(&work.title))
            {
                work.title = title;
                work.title_from_metadata = authored;
            }
            if work.circle.is_none() {
                work.circle = row.get("circle")?;
            }
            let added: String = row.get("added_at")?;
            if work.added_at.is_empty() || work.added_at > added {
                work.added_at = added;
            }
            if let Ok(tags) =
                serde_json::from_str::<Vec<String>>(&row.get::<_, String>("tags_json")?)
            {
                work.tags.extend(
                    tags.into_iter()
                        .filter(|tag| seen_tags.insert(tag.to_lowercase())),
                );
            }
            work.files(
                core,
                &mut files,
                row.get("root_id")?,
                id,
                row.get::<_, Option<String>>("cover")?.as_deref(),
            )?;
        }
        if !work.editions.is_empty() {
            result.push(work.finish(id));
        }
    }
    Ok(result)
}

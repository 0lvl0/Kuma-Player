//! Subtitle text is never interpreted as HTML.
use crate::{library, media, Core};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, LazyLock},
};

const MAX_BYTES: usize = 16 * 1024 * 1024;
pub async fn load(core: &Arc<Core>, v: &Value) -> Result<Value, String> {
    let raw = v["path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("缺少字幕路径。")?;
    let raw = raw.to_owned();
    let hints = v["workId"]
        .as_str()
        .filter(|id| id.starts_with("kikoeru:"))
        .map(|work| {
            (
                work.to_owned(),
                json!({"relativePath":v["relativePath"],"type":"subtitle",
            "mediaId":v["mediaId"],"sizeBytes":v["sizeBytes"]}),
            )
        });
    let path = core
        .blocking(move |core| {
            let path = core.durable_url(&raw).unwrap_or(raw);
            let Some((work, track)) = hints else {
                return Ok(path);
            };
            let scope = crate::kikoeru::resource_scope(core, &path, Some(&work))?;
            Ok(media::offline::playback_copy(core, &scope, &work, &track)
                .map_or(path, |file| file.path))
        })
        .await?;
    let mut data = vec![];
    let mut local_revision = None;
    if path.starts_with("http://") || path.starts_with("https://") {
        data = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            media::subtitle_bytes(core, &path, MAX_BYTES),
        )
        .await
        .map_err(|_| "读取字幕超时，请检查连接。")??;
    } else {
        use tokio::io::AsyncReadExt;
        let local = path.clone();
        let allowed = core
            .blocking(move |core| {
                let owned = matches!(extension(&local).as_str(), "lrc" | "srt" | "ass" | "vtt")
                    && library::owns_file(&*core.db.lock().map_err(|_| "资料库繁忙")?, &local);
                Ok(owned && library::is_bound_path(Path::new(&local)))
            })
            .await?;
        if !allowed {
            return Err("此字幕不在当前资料库中。".into());
        }
        let file = tokio::fs::File::open(&path)
            .await
            .map_err(|_| "找不到字幕文件。")?;
        file.take((MAX_BYTES + 1) as u64)
            .read_to_end(&mut data)
            .await
            .map_err(|_| "读取字幕失败。")?;
        if data.len() > MAX_BYTES {
            return Err("字幕文件过大。".into());
        }
        local_revision = v["localRevision"].as_str().map(str::to_owned);
    }
    tokio::task::spawn_blocking(move || {
        // Only an authorized local read can validate a timeline. The timestamp
        // and byte count alone may not change when a subtitle is edited in place.
        if let Some(previous) = local_revision {
            use sha2::{Digest, Sha256};
            let revision = hex::encode(Sha256::digest(&data));
            if previous == revision {
                return Ok(json!({ "revision": revision, "unchanged": true }));
            }
            let mut result = json!({ "revision": revision });
            result["cues"] = parse(&path, &decode(&data))?;
            return Ok(result);
        }
        parse(&path, &decode(&data))
    })
    .await
    .map_err(|_| "解析字幕失败。".to_owned())?
}

// Never reinterpret valid UTF-8. Old Chinese and Japanese lyric packs often
// lack a byte-order mark. Detect only the fallback, with bounded sampling.
fn decode(data: &[u8]) -> std::borrow::Cow<'_, str> {
    if let Some((encoding, _)) = encoding_rs::Encoding::for_bom(data) {
        return encoding.decode(data).0;
    }
    // Bare UTF-16 can look like UTF-8 with embedded NULs. Subtitle timestamps
    // provide a useful run of ASCII digits even for non-Latin text.
    if data.len().is_multiple_of(2) {
        let pairs = data.as_chunks::<2>().0;
        // Prefer the order indicated by the first ASCII character. In LE,
        // the common character 一 (U+4E00) resembles a BE ASCII 'N'.
        let prefix = pairs.first().copied().unwrap_or_default();
        let first = usize::from(prefix[1] == 0 && prefix[0].is_ascii_graphic());
        for side in [first, 1 - first] {
            // A single [0:00] lyric can have just six ASCII characters.
            let bracket = prefix[side] == 0 && prefix[1 - side] == b'[';
            let min_ascii = if bracket { 6 } else { 8 };
            if pairs
                .iter()
                .take(128)
                .filter(|b| b[side] == 0 && b[1 - side].is_ascii_graphic())
                .count()
                >= min_ascii
            {
                let enc = if side == 0 {
                    encoding_rs::UTF_16BE
                } else {
                    encoding_rs::UTF_16LE
                };
                return enc.decode(data).0;
            }
        }
    }
    if let Ok(text) = std::str::from_utf8(data) {
        return text.into();
    }
    let mut detector = chardetng::EncodingDetector::new(chardetng::Iso2022JpDetection::Deny);
    let sample = &data[..data.len().min(128 * 1024)];
    detector.feed(sample, sample.len() == data.len());
    detector
        .guess(None, chardetng::Utf8Detection::Deny)
        .decode(data)
        .0
}

fn extension(path: &str) -> String {
    let filename = if path.starts_with("http://") || path.starts_with("https://") {
        path.split(['?', '#']).next().unwrap_or(path)
    } else {
        path
    };
    Path::new(filename)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}
fn millis(s: &str) -> Option<u64> {
    let time = s.split_whitespace().next()?.replace(',', ".");
    let mut parts = time.split(':').rev();
    let sec = parts.next()?.parse::<f64>().ok()?;
    let min = parts.next()?.parse::<u64>().ok()?;
    let hour = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some()
        || !sec.is_finite()
        || sec < 0.0
        || sec > 60.0
        || min > 100000
        || hour > 10000
    {
        return None;
    }
    Some((hour * 3600 + min * 60) * 1000 + (sec * 1000.0).round() as u64)
}
fn cue(start: u64, end: u64, text: &str) -> Value {
    json!({"startMs":start,"endMs":end,"sourceText":text,"translatedText":null,"editedText":null})
}

// Some packs put the translation in a second record, sometimes after all
// originals. Keep source order, including for overlaps with different ends.
#[derive(Default)]
struct CueGroups {
    slots: HashMap<(u64, u64), usize>,
    rows: Vec<(u64, u64, Vec<String>)>,
}

impl CueGroups {
    fn push(&mut self, start: u64, end: u64, text: String) {
        // A zero-length cue can never become active. Ignore control and
        // formatting marks when checking for text, but keep them in real lines.
        static VISIBLE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"[^\s\p{Cc}\p{Cf}]").unwrap());
        if end <= start || !VISIBLE.is_match(&text) {
            return;
        }
        let index = *self.slots.entry((start, end)).or_insert_with(|| {
            self.rows.push((start, end, Vec::new()));
            self.rows.len() - 1
        });
        self.rows[index].2.push(text);
    }

    fn finish(self) -> Value {
        let mut cues = Vec::with_capacity(self.rows.len());
        for (start, end, rows) in self.rows {
            if rows.len() == 1 && !rows[0].contains('\n') {
                cues.push(cue(start, end, &rows[0]));
                continue;
            }
            let mut seen = HashSet::new();
            let mut source = Vec::new();
            let mut extra = Vec::new();
            for (index, row) in rows.iter().enumerate() {
                let lines = if index == 0 { &mut source } else { &mut extra };
                for line in row.lines().map(str::trim) {
                    if !line.is_empty() && seen.insert(line) {
                        lines.push(line);
                    }
                }
            }
            let mut merged = cue(start, end, &source.join("\n"));
            if !extra.is_empty() {
                merged["translatedText"] = Value::String(extra.join("\n"));
            }
            cues.push(merged);
        }
        Value::Array(cues)
    }
}

fn timing_line(line: &str) -> Option<(u64, u64)> {
    let (from, to) = line.split_once("-->")?;
    Some((millis(from)?, millis(to)?))
}

fn parse(path: &str, text: &str) -> Result<Value, String> {
    // Removing a bare CR would join the next cue to the current dialogue.
    static CR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r\n?").unwrap());
    let clean = CR.replace_all(text.trim_start_matches('\u{feff}'), "\n");
    let ext = extension(path);
    // Opaque Kikoeru URLs have no extension. A lyric can contain an arrow
    // and an SRT cue can start with "Dialogue:", so honor the first timing line.
    let format = match ext.as_str() {
        "ass" | "srt" | "vtt" | "lrc" => ext.as_str(),
        _ if clean.split_whitespace().next() == Some("WEBVTT") => "vtt",
        _ => clean
            .lines()
            .find_map(|line| {
                if line.starts_with("Dialogue:") {
                    Some("ass")
                } else {
                    timing_line(line).map(|_| "srt")
                }
            })
            .unwrap_or("lrc"),
    };
    let mut cues = CueGroups::default();
    if format == "ass" {
        static STYLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{[^}]*\}").unwrap());
        for line in clean.lines().filter_map(|s| s.strip_prefix("Dialogue:")) {
            let f: Vec<_> = line.splitn(10, ',').collect();
            if f.len() != 10 {
                continue;
            }
            if let (Some(a), Some(b)) = (millis(f[1]), millis(f[2])) {
                let body = STYLE.replace_all(f[9], "").replace("\\N", "\n");
                if !body.trim().is_empty() {
                    cues.push(a, b, body.trim().to_owned())
                }
            }
        }
    } else if matches!(format, "srt" | "vtt") {
        static SEPARATOR: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\n[\s\p{Cc}\p{Cf}]*\n").unwrap());
        for block in SEPARATOR.split(&clean) {
            if format == "vtt" && block.split_whitespace().next() == Some("NOTE") {
                continue;
            }
            let mut lines = block.lines().map(str::trim).filter(|s| !s.is_empty());
            if let Some((a, b)) = lines.find_map(timing_line) {
                let body = lines.collect::<Vec<_>>().join("\n");
                if !body.is_empty() {
                    cues.push(a, b, body)
                }
            }
        }
    } else {
        static STAMP: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^\[((?:\d{1,3}:)?\d{1,3}:\d\d(?:\.\d{1,3})?)\]").unwrap()
        });
        let mut starts = vec![];
        for mut line in clean.lines().map(str::trim_start) {
            let mut times = vec![];
            while let Some(m) = STAMP.captures(line) {
                if let Some(t) = millis(&m[1]) {
                    times.push(t)
                }
                line = line[m[0].len()..].trim_start();
            }
            if !line.trim().is_empty() {
                starts.extend(times.into_iter().map(|t| (t, line.trim())))
            }
        }
        if starts.is_empty() && ext != "lrc" {
            return Err("无法识别字幕格式。".into());
        }
        starts.sort_by_key(|p| p.0);
        // Equal timestamps share the next distinct start. Otherwise the
        // original line would have zero duration and only the last line plays.
        let mut groups = starts.chunk_by(|a, b| a.0 == b.0).peekable();
        while let Some(group) = groups.next() {
            let start = group[0].0;
            let end = groups.peek().map(|next| next[0].0).unwrap_or(start + 5000);
            for (_, line) in group {
                cues.push(start, end, (*line).to_owned());
            }
        }
    }
    if cues.rows.is_empty() {
        return Err("字幕中没有可显示的台词，请检查时间轴和内容。".into());
    }
    Ok(cues.finish())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_revisions_check_contents_and_permissions_before_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().join("profile")).unwrap();
        let root = dir.path().join("music");
        let work = root.join("album");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("track.wav"), b"song").unwrap();
        std::fs::write(work.join("track.lrc"), "[00:01]old").unwrap();
        library::allow_scan(&core, &root).unwrap();
        let scan = core
            .dispatch("library:scan", json!({"rootPath": root}))
            .await
            .unwrap();

        // Use the indexed path, just like the renderer. On macOS the temp
        // directory can start with /var, a symlink to /private/var.
        let indexed_root = Path::new(scan["rootPath"].as_str().unwrap());
        let path = indexed_root.join("album").join("track.lrc");
        let mut input = json!({ "path": path, "localRevision": "" });
        let initial = load(&core, &input).await.unwrap();
        assert_eq!(initial["cues"][0]["sourceText"], "old");
        input["localRevision"] = initial["revision"].clone();
        let hit = load(&core, &input).await.unwrap();
        assert_eq!(hit["unchanged"], true);
        assert!(hit.get("cues").is_none());
        std::fs::write(&path, "[00:01]new").unwrap();
        let updated = load(&core, &input).await.unwrap();
        assert_ne!(updated["revision"], initial["revision"]);
        assert_eq!(updated["cues"][0]["sourceText"], "new");
        assert_eq!(
            load(&core, &json!({"path": path})).await.unwrap(),
            updated["cues"]
        );

        let outside = indexed_root.parent().unwrap().join("outside.lrc");
        std::fs::rename(&path, &outside).unwrap();
        input["localRevision"] = updated["revision"].clone();
        assert!(load(&core, &input).await.is_err());
        input["path"] = json!(outside);
        assert!(load(&core, &input).await.is_err());
    }

    #[test]
    fn lrc_merges_matching_starts_before_computing_durations() {
        let rows = parse(
            "lyrics.lrc",
            "[00:01][00:03]おはよう\r\n  [00:03] [00:01.00] 早安\r[00:01]早安",
        )
        .unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 2);
        for (index, start, end) in [(0, 1000, 3000), (1, 3000, 8000)] {
            assert_eq!(rows[index]["startMs"], start);
            assert_eq!(rows[index]["endMs"], end);
            assert_eq!(rows[index]["sourceText"], "おはよう");
            assert_eq!(rows[index]["translatedText"], "早安");
        }
    }

    #[test]
    fn whitespace_separators_keep_future_cues_out_of_current_text() {
        for path in ["track.srt", "track.vtt", "https://example.test/track/1"] {
            let rows = parse(
                path,
                "1\r\n00:00:01.000 --> 00:00:02.000\r\n原文\r\n \r\n\
                 2\r\n00:00:01.000 --> 00:00:02.000\r\n译文\r\n\t\u{200b}\r\n\
                 3\r\n00:00:12.000 --> 00:00:15.000\r\n下一句",
            )
            .unwrap();
            assert_eq!(rows.as_array().unwrap().len(), 2, "{path}");
            assert_eq!(rows[0]["sourceText"], "原文");
            assert_eq!(rows[0]["translatedText"], "译文");
            assert_eq!(rows[1], cue(12000, 15000, "下一句"));
        }
    }

    #[test]
    fn webvtt_comments_are_not_dialogue() {
        let text = "WEBVTT\n\nNOTE 草稿\n00:01.000 --> 00:04.000\n弃用\n\n\
                    NOTEWORTHY\n00:04.000 --> 00:09.000\n正文";
        for path in ["track.vtt", "https://example.test/api/media/42"] {
            assert_eq!(parse(path, text).unwrap(), json!([cue(4000, 9000, "正文")]));
        }
    }

    #[test]
    fn only_identical_ranges_merge_even_when_records_are_not_adjacent() {
        for ext in ["srt", "vtt", "ass"] {
            let dialogue = |end: u8, text: &str| match ext {
                "ass" => format!(
                    "Dialogue: 0,0:00:01.00,0:00:0{end}.00,,0,0,0,0,,{}",
                    text.replace('\n', "\\N")
                ),
                _ => format!("00:00:01.000 --> 00:00:0{end}.000\n{text}\n"),
            };
            let text = [
                dialogue(3, "おはよう"),
                dialogue(4, "重叠"),
                dialogue(3, "おはよう\n早安"),
                dialogue(3, "早安"),
            ]
            .join("\n");
            let path = format!("track.{ext}");
            let rows = parse(&path, &text).unwrap();
            assert_eq!(
                parse(&path, &text.replace('\n', "\r")).unwrap(),
                rows,
                "{ext}"
            );
            assert_eq!(rows.as_array().unwrap().len(), 2, "{ext}");
            assert_eq!(rows[0]["sourceText"], "おはよう");
            assert_eq!(rows[0]["translatedText"], "早安");
            assert_eq!(rows[0]["endMs"], 3000);
            assert_eq!(rows[1], cue(1000, 4000, "重叠"));
        }
    }

    #[test]
    fn utf16_lyrics_without_bom_respect_short_timestamps_and_byte_order() {
        for text in [
            "[0:01]雨",
            "[00:01]あ",
            "[00:01]一分一秒，一朝一夕，一点一滴，一言一语。",
        ] {
            let le: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let be: Vec<u8> = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
            assert_eq!(decode(&le), text);
            assert_eq!(decode(&be), text);
        }
    }

    #[test]
    fn late_east_asian_lyric_packs_and_unicode() {
        for (enc, line) in [
            (encoding_rs::GB18030, "简体中文字幕，尝试播放第一段。"),
            (encoding_rs::BIG5, "繁體中文字幕，播放第一段。"),
            (
                encoding_rs::SHIFT_JIS,
                "こんにちは、音声ファイルのテストです。",
            ),
            (encoding_rs::UTF_8, "Unchanged · 星と雨と海 🌙"),
        ] {
            let text = format!("[00:01.00]{line}\n[00:03.00]{line}");
            let bytes = enc.encode(&text).0;
            assert_eq!(decode(&bytes), text, "{}", enc.name());
            let le: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let be: Vec<u8> = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
            assert_eq!(decode(&le), text);
            assert_eq!(decode(&be), text);
            assert_eq!(decode(&[&[255u8, 254][..], &le].concat()), text);
        }
    }

    #[test]
    fn known_extensions_take_precedence_over_format_markers_in_lyrics() {
        let line = "[00:01.00]左 --> 右";
        assert_eq!(
            parse("track.LRC", line).unwrap()[0],
            cue(1000, 6000, "左 --> 右")
        );
        let srt = "1\n00:00:01,000 --> 00:00:03,500\nDialogue: hello";
        assert_eq!(
            parse("track.srt", srt).unwrap()[0],
            cue(1000, 3500, "Dialogue: hello")
        );
        let opaque = "https://example.org/api/download/42";
        for (path, text) in [("a.lrc", line), ("a.srt", srt)] {
            assert_eq!(parse(opaque, text).unwrap(), parse(path, text).unwrap());
        }
        assert_eq!(
            parse(opaque, "[00:01]歌词").unwrap()[0],
            cue(1000, 6000, "歌词")
        );
        assert_eq!(
            parse(opaque, "00:01.0 --> 00:02.0\n歌词").unwrap()[0],
            cue(1000, 2000, "歌词")
        );
    }

    #[test]
    fn rejects_subtitles_without_displayable_dialogue() {
        for (path, text) in [
            ("a.srt", "\u{feff} \r\n"),
            ("a.srt", "没有时间轴"),
            ("a.srt", "00:00:04,000 --> 00:00:02,000\n字幕"),
            ("a.vtt", "WEBVTT\n\n00:00.000 --> 00:00.000\n字幕"),
            ("a.lrc", "[ti:标题]\n[ar:作者]\n[00:01.00]  "),
            ("a.lrc", "[00:00]\u{200b}\u{feff}"),
            (
                "a.ass",
                "Dialogue: 0,0:00:01.20,0:00:02.90,,0,0,0,0,,{\\an8}",
            ),
        ] {
            assert!(parse(path, text).unwrap_err().contains("没有可显示的台词"));
        }
        let mixed = "00:00.000 --> 00:00.000\n跳过\n\n00:00.000 --> 00:00.001\n♪";
        assert_eq!(parse("a.srt", mixed).unwrap(), json!([cue(0, 1, "♪")]));
    }

    #[test]
    fn formats() {
        assert_eq!(
            parse("a.lrc", "[01:02:03.25]长音轨").unwrap()[0]["startMs"],
            3_723_250
        );
        assert_eq!(extension("/音声/第 #01 话/问题?.srt"), "srt");
        assert_eq!(extension("https://example.test/file.vtt?a=1#cue"), "vtt");
        for (ext, text) in [
            ("srt", "1\r\n00:00:01,200 --> 00:00:02,900\r\n字幕"),
            ("vtt", "WEBVTT\n\n00:01.2 --> 00:02.9 align:end\n字幕"),
            (
                "ass",
                "Dialogue: 0,0:00:01.20,0:00:02.90,,0,0,0,0,,{\\an8}字幕",
            ),
            ("lrc", "[00:02.9]结束\n[00:01.2]字幕"),
        ] {
            let value = parse(&format!("track.{ext}"), text).unwrap();
            assert_eq!(value[0], cue(1200, 2900, "字幕"), "{ext}");
        }
    }
}

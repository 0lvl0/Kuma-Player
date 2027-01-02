use super::*;
use regex::Regex;
use std::sync::LazyLock;

static CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:RJ|BJ|VJ)[0-9]{6,8}$").unwrap());
static SEARCH_CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:RJ|BJ|VJ|CC)?[0-9]{6,8}$").unwrap());

fn string_param<'a>(p: &'a Value, name: &str) -> Result<&'a str, String> {
    match p.get(name) {
        Some(v) => v
            .as_str()
            .ok_or_else(|| invalid(&format!("{name} 必须是字符串。"))),
        None => Ok(""),
    }
}

pub(super) struct Search {
    path: String,
    fallback: Option<String>,
    page: u64,
    size: u64,
}

fn search(p: &Value, asmr: bool) -> Result<Search, String> {
    let page = page_param(p, "page", 1, MAX_SAFE_INT)?;
    let size = page_param(p, "pageSize", 50, 100)?;
    let mut query = string_param(p, "query")?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if query.encode_utf16().count() > 300 {
        return Err(invalid("搜索内容不能超过 300 个字符。"));
    }
    let exact = p.get("tagId").map(positive).transpose()?;
    let multi = p.get("tagIds");
    let names = p.get("asmrTagNames");
    if exact.is_some() && (!query.is_empty() || multi.is_some() || names.is_some())
        || multi.is_some() && asmr
        || names.is_some() && !asmr
    {
        return Err(invalid("不兼容的组合标签参数。"));
    }
    if let Some(tags) = names {
        let tags = tags
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or_else(|| invalid("ASMR.ONE 标签筛选参数无效。"))?;
        let mut seen = HashSet::new();
        let mut parts = vec![];
        for raw in tags {
            let name = raw
                .as_str()
                .filter(|s| !s.trim().is_empty() && !s.contains(['$', '\r', '\n']))
                .ok_or_else(|| invalid("ASMR.ONE 标签筛选参数无效。"))?
                .trim();
            if seen.insert(name) {
                parts.push(format!("$tagw:{name}$"));
            }
        }
        if !query.is_empty() {
            parts.push(query);
        }
        query = parts.join(" ");
    }

    // The public catalog is cached by the complete website URL. Use its
    // native page size from page one onwards, never changing offsets mid-list.
    // Search and tag requests remain scoped to their own endpoints.
    let public_catalog = asmr && exact.is_none() && query.is_empty();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if !public_catalog {
        params
            .append_pair("page", &page.to_string())
            .append_pair("pageSize", &size.to_string());
    }
    if p.get("sort").is_some() {
        let order = match string_param(p, "sort")? {
            "updated" if asmr => "create_date",
            "updated" => "created_at",
            "release" => "release",
            "rating" => "rate_average_2dp",
            _ => return Err(invalid("sort 参数无效。")),
        };
        params.append_pair("order", order);
    }
    if p.get("order").is_some() {
        let sort = string_param(p, "order")?;
        if !matches!(sort, "asc" | "desc") {
            return Err(invalid("order 参数无效。"));
        }
        params.append_pair("sort", sort);
    }
    if public_catalog {
        params.append_pair("page", &page.to_string());
    }
    match (asmr, string_param(p, "subtitle")?) {
        (true, "without") => {
            return Err(invalid(
                "ASMR.ONE 暂不支持仅查看无字幕作品，请选择全部或有字幕。",
            ))
        }
        (true, "with") => {
            params.append_pair("subtitle", "1");
        }
        (true, "" | "all") => {
            params.append_pair("subtitle", "0");
        }
        (false, "with") => {
            params.append_pair("lyric", "ai_local");
        }
        (false, "without") => {
            params.append_pair("lyric", "no");
        }
        (false, "" | "all") => (),
        _ => return Err(invalid("subtitle 参数无效。")),
    }
    if asmr && !query.is_empty() {
        params.append_pair("includeTranslationWorks", "true");
    }

    let mut suffix = params.finish();
    let mut fallback = None;
    let legacy_search = || format!("/api/search/{}", component(&query));
    let endpoint = if multi.is_some() || (!asmr && query.contains(' ')) {
        let mut conditions = vec![];
        if let Some(ids) = multi {
            let ids = ids
                .as_array()
                .filter(|a| !a.is_empty())
                .ok_or_else(|| invalid("标签筛选参数无效。"))?;
            let mut seen = HashSet::new();
            for raw in ids {
                let id = positive(raw)?;
                if seen.insert(id) {
                    conditions.push(json!({"t":3,"d":id.to_string()}));
                }
            }
        } else {
            // Older servers only have the path-based keyword route. Never
            // fall back to it if doing so would silently drop selected tags.
            fallback = Some(format!("{}?{suffix}", legacy_search()));
        }
        // Number17 intersects advanced conditions. A single fuzzy condition
        // containing spaces instead searches for that entire phrase.
        let mut seen = HashSet::new();
        for term in query.split_whitespace().filter(|term| seen.insert(*term)) {
            conditions.push(if SEARCH_CODE.is_match(term) {
                json!({"t":5, "d":term.to_ascii_uppercase()})
            } else {
                json!({"t":1, "d":term})
            });
        }
        let advanced = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("isAdvance", "1")
            .append_pair("keyword", &Value::Array(conditions).to_string())
            .finish();
        suffix.push('&');
        suffix.push_str(&advanced);
        "/api/search".into()
    } else if let Some(id) = exact {
        format!("/api/tags/{id}/works")
    } else if !query.is_empty() {
        if !asmr {
            let keyword = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("keyword", &query)
                .finish();
            fallback = Some(format!("/api/search?{keyword}&{suffix}"));
        }
        legacy_search()
    } else {
        "/api/works".into()
    };
    Ok(Search {
        path: format!("{endpoint}?{suffix}"),
        fallback,
        page,
        size,
    })
}

fn tags(value: &Value, asmr: bool) -> Result<Value, String> {
    let rows = value
        .as_array()
        .ok_or_else(|| invalid("Kikoeru 标签响应格式无效。"))?;
    let mut frequencies = HashMap::new();
    if asmr {
        for name in rows.iter().filter_map(|r| clean(&r["name"])) {
            *frequencies.entry(name).or_insert(0) += 1;
        }
    }
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for row in rows {
        if !row.is_object() {
            return Err(invalid("Kikoeru 标签响应格式无效。"));
        }
        let Some(name) = clean(&row["name"]) else {
            continue;
        };
        let Some(id) = count(&row["id"]).filter(|n| *n > 0) else {
            continue;
        };
        let mut item = json!({"id":id,"name":name});
        if !row["count"].is_null() {
            let Some(n) = count(&row["count"]).filter(|n| *n > 0) else {
                continue;
            };
            item["count"] = json!(n);
        }
        if !seen.insert(id) {
            continue;
        }
        if asmr {
            let mut aliases = vec![];
            for locale in ["ja-jp", "en-us", "zh-cn"] {
                if let Some(alias) = clean(&row["i18n"][locale]["name"]) {
                    if !alias.contains('$')
                        && !frequencies.contains_key(alias)
                        && !aliases.contains(&alias)
                    {
                        aliases.push(alias);
                    }
                }
            }
            if let Some(&alias) = aliases.first() {
                if frequencies[name] > 1 {
                    item["name"] = json!(format!("{name} · {alias}"));
                    item["originalName"] = json!(name);
                    item["searchName"] = json!(alias);
                }
                item["aliases"] = json!(aliases);
            }
        }
        result.push(item);
    }
    result.sort_by(|a, b| {
        b["count"]
            .as_u64()
            .cmp(&a["count"].as_u64())
            .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });
    Ok(Value::Array(result))
}

fn audio(path: &str) -> bool {
    matches!(
        extension(path).as_str(),
        "wav" | "mp3" | "flac" | "m4a" | "ogg"
    )
}
fn video(path: &str) -> bool {
    matches!(extension(path).as_str(), "mp4" | "webm" | "mkv")
}
fn subtitle(path: &str) -> bool {
    matches!(extension(path).as_str(), "lrc" | "vtt" | "srt" | "ass")
}
fn extension(path: &str) -> String {
    path.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn malformed() -> String {
    invalid("Kikoeru 作品响应格式无效。")
}
fn duration(value: &Value) -> Result<Option<u64>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let seconds = value.as_f64().filter(|v| *v >= 0.0).ok_or_else(malformed)?;
    let ms = (seconds * 1000.0).round();
    if !ms.is_finite() || ms > MAX_SAFE_INT as f64 {
        return Err(malformed());
    }
    Ok(Some(ms as u64))
}

fn names(value: &Value) -> Result<Vec<&str>, String> {
    if value.is_null() {
        return Ok(vec![]);
    }
    let rows = value.as_array().ok_or_else(malformed)?;
    if rows
        .iter()
        .any(|r| !r.is_object() || (!r["name"].is_null() && !r["name"].is_string()))
    {
        return Err(malformed());
    }
    Ok(rows.iter().filter_map(|r| clean(&r["name"])).collect())
}

#[test]
fn duration_fits_both_javascript_and_sqlite() {
    assert_eq!(duration(&json!(1.25)).unwrap(), Some(1250));
    assert_eq!(duration(&Value::Null).unwrap(), None);
    for invalid in [json!(-0.1), json!(1e15), json!(1e307)] {
        assert!(duration(&invalid).is_err());
    }
}

fn validate_work(work: &Value) -> Result<String, String> {
    let id = identifier(&work["id"])?;
    for key in [
        "title",
        "name",
        "lyric_status",
        "created_at",
        "updated_at",
        "release",
        "rjCode",
        "rj_code",
        "product_id",
        "source_id",
        "mainCoverUrl",
    ] {
        if !work[key].is_null() && !work[key].is_string() {
            return Err(malformed());
        }
    }
    if ["nsfw", "has_subtitle"]
        .iter()
        .any(|key| !work[*key].is_null() && !work[*key].is_boolean())
        || ["memo", "circle"]
            .iter()
            .any(|key| !work[*key].is_null() && !work[*key].is_object())
        || ["rate_average_2dp", "userRating"]
            .iter()
            .any(|key| !work[*key].is_null() && !work[*key].is_number())
    {
        return Err(malformed());
    }
    duration(&work["duration"])?;
    duration(&work["memo"]["totalDuration"])?;
    let lengths = &work["memo"]["duration"];
    if !lengths.is_null() {
        for length in lengths.as_object().ok_or_else(malformed)?.values() {
            duration(length)?.ok_or_else(malformed)?;
        }
    }
    Ok(id)
}

fn pagination(value: &Value, page: u64, size: u64) -> Result<(u64, u64, u64), String> {
    let works = value["works"].as_array().ok_or_else(malformed)?;
    let Some(pagination) = value.get("pagination") else {
        return Ok((page, size, works.len() as u64));
    };
    let current = integer(&pagination["currentPage"]).ok_or_else(malformed)?;
    let actual_size = positive(&pagination["pageSize"])?;
    let total = integer(&pagination["totalCount"]).ok_or_else(malformed)?;
    Ok((current, actual_size, total))
}

fn cover_path(base: &str, id: &str, work: &Value) -> Result<String, String> {
    if is_asmr(base) {
        let fallback = format!("/api/cover/{id}.jpg?type=main");
        resolve_resource(base, clean(&work["mainCoverUrl"]).unwrap_or(&fallback))
    } else {
        Ok(format!("{base}/api/cover/{id}"))
    }
}

/// Login and anonymous latency checks require a fully usable works response,
/// but must not register media or alter the current library.
pub(super) fn verify_page(base: &str, value: &Value) -> Result<(), String> {
    pagination(value, 1, 1)?;
    for work in value["works"].as_array().ok_or_else(malformed)? {
        let id = validate_work(work)?;
        names(&work["vas"])?;
        names(&work["tags"])?;
        cover_path(base, &id, work)?;
    }
    Ok(())
}

// Collect media grants as a group. No partial track tree or malformed page
// should authorize renderer-controlled reads under the user's credential.
struct Grants<'a> {
    root: &'a Root,
    scope: String,
    resources: Vec<(String, [u8; 32])>,
}

impl<'a> Grants<'a> {
    fn new(root: &'a Root) -> Self {
        Self {
            root,
            scope: root.scope(),
            resources: Vec::new(),
        }
    }

    fn add(&mut self, key: &str, url: &str) {
        self.resources
            .push((key.into(), self.root.resource_digest(url)));
    }

    fn save(self, core: &Core) -> Result<(), String> {
        self.commit(core, None)
    }
    fn commit(self, core: &Core, tracks: Option<(&str, &[Value])>) -> Result<(), String> {
        let db = database(core)?;
        self.root.check(&db)?;
        let tx = db.unchecked_transaction().map_err(db_error)?;
        {
            let mut insert = tx.prepare_cached(
                "INSERT OR IGNORE INTO kikoeru_resources(scope,digest,work_id) VALUES (?1,?2,?3)"
            ).map_err(db_error)?;
            for (work_id, digest) in self.resources {
                insert
                    .execute(params![self.scope, &digest[..], work_id])
                    .map_err(db_error)?;
            }
        }
        if let Some((work, media)) = tracks {
            library::refresh_track_links(&tx, work, media)
                .map_err(|_| "无法更新音轨播放位置。".to_owned())?;
        }
        tx.commit().map_err(db_error)
    }

    fn image(&self, core: &Core, url: &str) -> String {
        // The host reauthorizes by scope when bytes are requested, including
        // any JWT renewal after the original directory was opened.
        core.remote_url(url, None, &self.scope, false)
    }

    fn work(&mut self, core: &Core, mut work: Value) -> Result<Value, String> {
        let id = validate_work(&work)?;
        let base = &self.root.base;
        let asmr = is_asmr(base);
        let circle = clean(&work["circle"]["name"])
            .or_else(|| clean(&work["name"]))
            .map(str::to_owned);
        let title = clean(&work["title"])
            .or_else(|| clean(&work["name"]))
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Kikoeru {id}"));
        let rj = ["rjCode", "rj_code", "product_id", "source_id"]
            .iter()
            .filter(|key| asmr || **key != "source_id")
            .filter_map(|key| clean(&work[*key]))
            .find(|s| CODE.is_match(s))
            .map(str::to_ascii_uppercase);
        let lengths = work["memo"]["duration"].as_object();
        let audio_count = lengths
            .into_iter()
            .flat_map(|dur| dur.keys())
            .filter(|s| audio(s))
            .count();
        let video_count = lengths
            .into_iter()
            .flat_map(|dur| dur.keys())
            .filter(|s| video(s))
            .count();
        let durations = duration(&work["memo"]["totalDuration"])?.or(if asmr {
            duration(&work["duration"])?
        } else {
            None
        });
        let has_subtitles = if asmr {
            work["has_subtitle"] == true
        } else {
            clean(&work["lyric_status"]).is_some()
        };
        let cover = cover_path(base, &id, &work)?;
        let key = self.root.work_key(&id);
        self.add(&key, &cover);
        let cover_url = self
            .root
            .image_handle(core, &cover, &self.scope, Some(&key));
        work["voiceActors"] = json!(names(&work["vas"])?);
        work["genres"] = json!(names(&work["tags"])?);
        work["kikoeruWorkId"] = json!(id);
        work["provider"] = json!("kikoeru");
        work["circle"] = json!(circle);
        work["durationMs"] = json!(durations);
        work["totalDurationMs"] = json!(durations);
        // Older Kikoeru catalogs use Japanese by default. Prefer an explicit
        // language when the source supplies one, including regional variants.
        let language = match clean(&work["language"])
            .unwrap_or("ja")
            .split(['-', '_'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "zh" | "chi" | "zho" | "中文" => "zh",
            "en" | "eng" | "英文" => "en",
            "ja" | "jp" | "jpn" | "日文" => "ja",
            "ko" | "kor" => "ko",
            "mixed" => "mixed",
            _ => "unknown",
        };
        let mut result = json!({
            "id":key,"sourceType":"kikoeru","externalId":rj.as_ref().unwrap_or(&id),"rjCode":rj,
            "workKind":"folder","language":language,"creator":circle,"title":title,"coverPath":cover_url,
            "rootPaths":[base],"audioCount":audio_count,"imageCount":0,"videoCount":video_count,
            "mediaCountsKnown":audio_count+video_count>0,"hasSubtitles":has_subtitles,"progress":0,
            "mediaFiles":[],"subtitleFiles":[]
        });
        result["metadataJson"] = work;
        Ok(result)
    }
}

pub(super) fn page(
    core: &Core,
    root: &Root,
    mut value: Value,
    page: u64,
    size: u64,
) -> Result<Value, String> {
    let (current, actual, total) = pagination(&value, page, size)?;
    let mut grants = Grants::new(root);
    let works = value["works"].as_array_mut().ok_or_else(malformed)?;
    for work in works.iter_mut() {
        *work = grants.work(core, work.take())?;
    }
    grants.save(core)?;
    let mut output = json!({"currentPage":current,"pageSize":actual,"totalCount":total,
        "totalPages":total.div_ceil(actual)});
    output["items"] = value["works"].take();
    Ok(output)
}

struct Track {
    path: String,
    kind: String,
    hash: String,
    url: String,
    millis: Option<u64>,
    size: Option<u64>,
}

#[derive(Clone, Copy)]
struct TrackSource<'a> {
    root: &'a Root,
    endpoint: &'a str,
    download: bool,
}

fn flatten(
    origin: TrackSource<'_>,
    nodes: &[Value],
    prefix: &str,
    depth: usize,
    visited: &mut usize,
    tracks: &mut Vec<Track>,
) -> Result<(), String> {
    let TrackSource {
        root,
        endpoint,
        download,
    } = origin;
    if nodes.is_empty() {
        return Ok(());
    }
    *visited += nodes.len();
    if *visited > 10_000 {
        return Err(invalid("Kikoeru 音轨树超过节点上限（10000）。"));
    }
    if depth > 32 {
        return Err(invalid("Kikoeru 音轨树超过层级上限（32）。"));
    }
    for node in nodes {
        let kind = clean(&node["type"]).ok_or_else(malformed)?;
        let title = node["title"].as_str().ok_or_else(malformed)?;
        let path = if prefix.is_empty() {
            title.to_owned()
        } else {
            format!("{prefix}/{title}")
        };
        if path.len() > 32768 {
            return Err(invalid("Kikoeru 音轨路径过长。"));
        }
        if kind == "folder" {
            if let Some(children) = node.get("children") {
                flatten(
                    origin,
                    children.as_array().ok_or_else(malformed)?,
                    &path,
                    depth + 1,
                    visited,
                    tracks,
                )?;
            }
            continue;
        }
        let kind = match kind {
            "audio" | "video" | "other" if video(&path) => "video",
            "audio" | "image" | "video" => kind,
            "text" if subtitle(&path) => "subtitle",
            _ => continue,
        };
        let Some(hash) = clean(&node["hash"]) else {
            continue;
        };
        let original = clean(&node["mediaDownloadUrl"]);
        let stream = clean(&node["mediaStreamUrl"]);
        let Some(source) = (if download {
            original.or(stream)
        } else {
            stream.or(original)
        }) else {
            continue;
        };
        // Some servers return an absolute LAN URL (or a reverse-proxy mount).
        // Keep the exact API tail in the canonical grant and saved queue.
        let url = if endpoint == root.base {
            resolve_resource(&root.base, source)?
        } else {
            match resolve_resource(endpoint, source) {
                Ok(actual) if api_resource(endpoint, &actual) => {
                    let tail = actual.strip_prefix(endpoint).ok_or_else(malformed)?;
                    resolve_resource(&root.base, &format!("{}{tail}", root.base))?
                }
                _ => resolve_resource(&root.base, source)?,
            }
        };
        tracks.push(Track {
            path,
            kind: kind.into(),
            hash: component(hash),
            url,
            millis: duration(&node["duration"])?,
            size: ["sizeBytes", "size", "fileSize", "file_size", "bytes"]
                .iter()
                .find_map(|key| count(&node[*key]).filter(|n| *n > 0)),
        });
    }
    Ok(())
}

fn tracks(
    core: &Core,
    root: &Root,
    endpoint: &str,
    id: &str,
    value: &Value,
    download: bool,
) -> Result<Value, String> {
    let mut items = Vec::new();
    let mut visited = 0;
    flatten(
        TrackSource {
            root,
            endpoint,
            download,
        },
        value.as_array().ok_or_else(malformed)?,
        "",
        0,
        &mut visited,
        &mut items,
    )?;
    let mut grants = Grants::new(root);
    let key = root.work_key(id);
    let mut subtitles = Vec::new();
    for track in &items {
        grants.add(&key, &track.url);
        if track.kind == "subtitle" {
            subtitles.push(
                json!({"id":format!("kikoeru:root-{}:subtitle:{}",root.id,track.hash),
                "path":track.url,"url":track.url,"relativePath":track.path,"sizeBytes":track.size}),
            );
        }
    }
    let mut media = Vec::new();
    let subtitle_index = library::SubtitleIndex::new(&subtitles);
    let (mut audios, mut videos, mut images) = (0, 0, 0);
    for track in items {
        match track.kind.as_str() {
            "audio" => audios += 1,
            "image" => images += 1,
            "video" => videos += 1,
            _ => continue,
        }
        let matched = if track.kind == "image" {
            None
        } else {
            subtitle_index.find(&track.path)
        };
        let url = if track.kind == "image" {
            grants.image(core, &track.url)
        } else {
            track.url.clone()
        };
        media.push(
            json!({"id":format!("kikoeru:root-{}:media:{}",root.id,track.hash),
            "type":track.kind,"path":track.url,"url":url,"streamUrl":null,"relativePath":track.path,
            "durationMs":track.millis,"sizeBytes":track.size,"matchedSubtitle":matched}),
        );
    }
    // A download endpoint can differ from the live stream (e.g. original
    // WAV vs a transcoded preview). Never replace the active queue's links.
    if download {
        grants.save(core)?;
    } else {
        grants.commit(core, Some((&key, &media)))?;
    }
    let mut output = json!({"audioCount":audios,"videoCount":videos,"imageCount":images,"hasSubtitles":!subtitles.is_empty()});
    output["mediaFiles"] = Value::Array(media);
    output["subtitleFiles"] = Value::Array(subtitles);
    Ok(output)
}

pub(super) enum Request {
    Tags,
    Works(Search),
    Work(String),
    Tracks { id: String, download: bool },
}

pub(super) fn validate(channel: &str, p: &Value, asmr: bool) -> Result<Request, String> {
    match channel {
        "kikoeru:listTags" => Ok(Request::Tags),
        "kikoeru:listWorks" => Ok(Request::Works(search(p, asmr)?)),
        "kikoeru:getWork" => Ok(Request::Work(identifier(&p["workId"])?)),
        "kikoeru:getTracks" => Ok(Request::Tracks {
            id: identifier(&p["workId"])?,
            download: p["download"] == true,
        }),
        _ => Err(invalid("不支持的 Kikoeru 功能。")),
    }
}

pub(super) async fn request(
    core: &Arc<Core>,
    root: &Root,
    request: Request,
) -> Result<Value, String> {
    let asmr = is_asmr(&root.base);
    match request {
        Request::Tags => {
            let path = if asmr { "/api/tags/" } else { "/api/tags" };
            tags(&session::request(core, root, path, None).await?, asmr)
        }
        Request::Works(filter) => {
            let response = match session::request(core, root, &filter.path, None).await {
                Err(e) if session::missing(&e) && filter.fallback.is_some() => {
                    session::request(core, root, filter.fallback.as_deref().unwrap(), None).await?
                }
                res => res?,
            };
            let root = root.clone();
            core.blocking(move |core| page(core, &root, response, filter.page, filter.size))
                .await
        }
        Request::Work(id) => {
            let work = session::request(core, root, &format!("/api/work/{id}"), None).await?;
            let root = root.clone();
            core.blocking(move |core| {
                let mut grants = Grants::new(&root);
                let result = grants.work(core, work)?;
                grants.save(core)?;
                Ok(result)
            })
            .await
        }
        Request::Tracks { id, download } => {
            let path = format!("/api/tracks/{id}{}", if asmr { "?v=2" } else { "" });
            let (value, endpoint) = session::request_with_endpoint(core, root, &path, None).await?;
            let root = root.clone();
            core.blocking(move |core| tracks(core, &root, &endpoint, &id, &value, download))
                .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asmr_catalog_keeps_website_paging_and_never_drops_filters() {
        let mut params = json!({
            "sort":"updated", "order":"desc", "pageSize":30, "subtitle":"all"
        });
        for page in [1, 2, 3] {
            params["page"] = json!(page);
            let query = search(&params, true).unwrap();
            assert_eq!(
                query.path,
                format!("/api/works?order=create_date&sort=desc&page={page}&subtitle=0")
            );
            assert!(query.fallback.is_none());
        }
        let params = json!({
            "sort":"rating", "order":"asc", "pageSize":60, "subtitle":"with", "page":2
        });
        assert_eq!(
            search(&params, true).unwrap().path,
            "/api/works?order=rate_average_2dp&sort=asc&page=2&subtitle=1"
        );
        assert_eq!(
            search(&params, false).unwrap().path,
            "/api/works?page=2&pageSize=60&order=rate_average_2dp&sort=asc&lyric=ai_local"
        );
        let tag = search(&json!({"tagId":70,"pageSize":30}), true).unwrap();
        assert_eq!(tag.path, "/api/tags/70/works?page=1&pageSize=30&subtitle=0");
        assert!(tag.fallback.is_none());
        let response = json!({
            "works":[], "pagination":{"currentPage":2,"pageSize":20,"totalCount":67}
        });
        assert_eq!(pagination(&response, 2, 30).unwrap(), (2, 20, 67));
    }

    #[test]
    fn combined_search_preserves_both_protocols_and_legacy_fallback() {
        let q=search(&json!({
            "page":2,"query":" rj123456 ","tagIds":[8,7,8],"subtitle":"with","sort":"updated","order":"desc"
        }),false).unwrap();
        let url = Url::parse(&format!("http://test{}", q.path)).unwrap();
        let args: HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(url.path(), "/api/search");
        assert_eq!(args["page"], "2");
        assert_eq!(args["order"], "created_at");
        assert_eq!(args["sort"], "desc");
        assert_eq!(args["lyric"], "ai_local");
        assert_eq!(args["isAdvance"], "1");
        assert_eq!(
            serde_json::from_str::<Value>(&args["keyword"]).unwrap(),
            json!([
                {"t":3,"d":"8"},{"t":3,"d":"7"},{"t":5,"d":"RJ123456"}
            ])
        );
        assert!(q.fallback.is_none());
        let q=search(&json!({"query":" Rain & 风 ","asmrTagNames":["日常/生活","ASMR","ASMR"],"sort":"updated","subtitle":"with"}),true).unwrap();
        assert_eq!(q.path,format!("/api/search/{}?page=1&pageSize=50&order=create_date&subtitle=1&includeTranslationWorks=true",
            component("$tagw:日常/生活$ $tagw:ASMR$ Rain & 风")));
        assert_eq!(
            search(&json!({"query":"wind"}), false)
                .unwrap()
                .fallback
                .as_deref(),
            Some("/api/search?keyword=wind&page=1&pageSize=50")
        );
        assert_eq!(
            search(&json!({"tagId":23,"subtitle":"without"}), false)
                .unwrap()
                .path,
            "/api/tags/23/works?page=1&pageSize=50&lyric=no"
        );
        for forbidden in [
            json!({"query":"a","tagId":2}),
            json!({"asmrTagNames":["a$"]}),
            json!({"tagIds":[42]}),
            json!({"pageSize":101}),
            json!({"subtitle":"without"}),
        ] {
            assert!(search(&forbidden, true).is_err());
        }
    }

    #[test]
    fn multi_term_search_intersects_on_server_and_keeps_pagination() {
        let keywords = "  雨　ASMR   rj123456 雨 ";
        for tags in [false, true] {
            let mut params = json!({"query":keywords, "page":4, "pageSize":20, "subtitle":"with", "sort":"release"});
            let mut conditions = vec![];
            if tags {
                params["tagIds"] = json!([7]);
                conditions.push(json!({"t":3,"d":"7"}));
            }
            conditions.extend([
                json!({"t":1,"d":"雨"}),
                json!({"t":1,"d":"ASMR"}),
                json!({"t":5,"d":"RJ123456"}),
            ]);
            let req = search(&params, false).unwrap();
            let url = Url::parse(&format!("http://test{}", req.path)).unwrap();
            let args: HashMap<_, _> = url.query_pairs().collect();
            assert_eq!(url.path(), "/api/search");
            assert_eq!(args["page"], "4");
            assert_eq!(args["pageSize"], "20");
            assert_eq!(args["order"], "release");
            assert_eq!(args["lyric"], "ai_local");
            assert_eq!(args["isAdvance"], "1");
            assert_eq!(
                serde_json::from_str::<Value>(&args["keyword"]).unwrap(),
                json!(conditions)
            );
            assert_eq!(req.fallback.is_some(), !tags);
            if let Some(fallback) = req.fallback {
                assert_eq!(
                    fallback,
                    format!(
                        "/api/search/{}?page=4&pageSize=20&order=release&lyric=ai_local",
                        component("雨 ASMR rj123456 雨")
                    )
                );
            }
        }
        let req = search(
            &json!({"query":" 雨　 ASMR", "page":4, "pageSize":20, "asmrTagNames":["Voice Tag"]}),
            true,
        )
        .unwrap();
        assert_eq!(
            req.path,
            format!(
                "/api/search/{}?page=4&pageSize=20&subtitle=0&includeTranslationWorks=true",
                component("$tagw:Voice Tag$ 雨 ASMR")
            )
        );
    }

    #[test]
    fn translated_duplicate_tags_and_track_limits() {
        let rows = tags(
            &json!([
                {"id":"1","name":"短发","count":"4","i18n":{"ja-jp":{"name":"短髪"}}},
                {"id":2,"name":"短发","count":7,"i18n":{"ja-jp":{"name":"ショートカット"}}},
                {"id":3,"name":"未使用","count":0}
            ]),
            true,
        )
        .unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 2);
        assert_eq!(rows[0]["name"], "短发 · ショートカット");
        assert_eq!(rows[1]["searchName"], "短髪");
        let root = Root {
            id: 1,
            base: MIRRORS[0].to_owned(),
            username: None,
            revision: 0,
        };
        let mut tracks = vec![];
        let nodes = vec![json!({"type":"folder","title":"a"})];
        let source = TrackSource {
            root: &root,
            endpoint: &root.base,
            download: false,
        };
        assert!(flatten(source, &nodes, "", 33, &mut 0, &mut tracks).is_err());
        assert!(flatten(source, &nodes, "", 0, &mut 10_000, &mut tracks).is_err());
    }
}

//! Read-only, deterministic cataloguing. No absolute path or sidecar URL is
//! carried into the index, and a sidecar can only select an image we observed.
use crate::library::{canonical, classify};
use labels::{code, translated, Label};
use metadata::Metadata;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::Read,
    path::Path,
    time::UNIX_EPOCH,
};
use unicode_normalization::UnicodeNormalization;

mod labels;
mod metadata;
#[cfg(test)]
mod tests;

pub const MAX_FILES: usize = 100_000;
pub const MAX_DEPTH: usize = 32;
pub const MAX_METADATA: u64 = 1024 * 1024;

const READ_ERROR: &str = "无法读取音声漫画目录，请检查文件夹和访问权限。";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct File {
    pub(super) relative_path: String,
    pub(super) kind: String,
    pub(super) size_bytes: u64,
    pub(super) modified_ms: i64,
    pub(super) edition: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Work {
    pub(super) key: String,
    pub(super) code: Option<String>,
    pub(super) title: String,
    pub(super) title_from_metadata: bool,
    pub(super) circle: Option<String>,
    pub(super) tags: Vec<String>,
    pub(super) cover: Option<String>,
    pub(super) files: Vec<File>,
}

pub fn ignored(name: &str) -> bool {
    name.is_empty()
        || name.starts_with('.')
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "@eadir" | "__macosx" | "#recycle" | "$recycle.bin" | "system volume information"
        )
}

pub fn sidecar(name: &str) -> bool {
    name.eq_ignore_ascii_case("ComicInfo.xml") || name.to_ascii_lowercase().ends_with(".json")
}

fn generic_metadata(name: &str) -> Option<usize> {
    ["metadata.json", "info.json", "work.json", "ComicInfo.xml"]
        .iter()
        .position(|file| name.eq_ignore_ascii_case(file))
}

fn stem(path: &str) -> &str {
    Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
}

fn folded(text: &str) -> String {
    text.nfc().collect::<String>().to_lowercase()
}

pub(super) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return true;
        }
    }
    meta.is_symlink()
}

#[derive(Default)]
struct Inventory {
    count: usize,
    files: Vec<File>,
    sidecars: Vec<String>,
}

impl Inventory {
    fn walk(&mut self, root: &Path, dir: &Path, depth: usize) -> Result<(), String> {
        if depth > MAX_DEPTH {
            return Err("音声漫画目录层级太深，请直接选择作品所在的文件夹。".into());
        }
        if canonical(dir).map_err(|_| READ_ERROR)? != dir || !dir.starts_with(root) {
            return Err(READ_ERROR.into());
        }
        for entry in fs::read_dir(dir).map_err(|_| READ_ERROR)? {
            let entry = entry.map_err(|_| READ_ERROR)?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|s| !ignored(s)) else {
                continue;
            };
            let path = entry.path();
            let stat = entry.metadata().map_err(|_| READ_ERROR)?;
            if linked(&stat) {
                continue;
            }
            if stat.is_dir() {
                self.walk(root, &path, depth + 1)?;
                continue;
            }
            if !stat.is_file() {
                continue;
            }
            let kind = classify(&path);
            if kind.is_none() && (!sidecar(name) || stat.len() > MAX_METADATA) {
                continue;
            }
            self.count += 1;
            if self.count > MAX_FILES {
                return Err("音声漫画目录文件太多，请分批添加作品所在的文件夹。".into());
            }
            let relative = path
                .strip_prefix(root)
                .ok()
                .and_then(Path::to_str)
                .ok_or(READ_ERROR)?
                .replace(std::path::MAIN_SEPARATOR, "/");
            let Some(kind) = kind else {
                self.sidecars.push(relative);
                continue;
            };
            let modified = stat
                .modified()
                .map_err(|_| READ_ERROR)?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            self.files.push(File {
                edition: (kind == "video").then(|| {
                    if translated(&relative) {
                        "translated"
                    } else {
                        "original"
                    }
                    .into()
                }),
                relative_path: relative,
                kind: kind.to_owned(),
                size_bytes: stat.len(),
                modified_ms: modified.as_millis() as i64,
            });
        }
        Ok(())
    }
}

fn read_metadata(root: &Path, relative: &str) -> Option<Metadata> {
    let path = root.join(relative);
    let stat = fs::symlink_metadata(&path).ok()?;
    if !stat.is_file()
        || linked(&stat)
        || stat.len() > MAX_METADATA
        || !path.starts_with(root)
        || canonical(&path).ok()? != path
    {
        return None;
    }
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(&path).ok()?;
    if !file.metadata().ok()?.is_file() || canonical(&path).ok()? != path {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_METADATA + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 > MAX_METADATA {
        return None;
    }
    let mut meta = Metadata::parse(&text, relative.to_ascii_lowercase().ends_with(".xml"));
    if let (Some((dir, _)), Some(cover)) = (relative.rsplit_once('/'), meta.cover.as_mut()) {
        *cover = format!("{dir}/{cover}");
    }
    Some(meta)
}

fn cover_rank(path: &str, preferred: Option<&str>) -> (u8, usize) {
    let priority = if preferred.is_some_and(|p| path.eq_ignore_ascii_case(p)) {
        0
    } else {
        match stem(path).to_ascii_lowercase().as_str() {
            "cover" | "封面" => 1,
            "folder" => 2,
            "front" | "jacket" | "poster" | "main" | "package" => 3,
            _ => 4,
        }
    };
    (priority, path.matches('/').count())
}

#[derive(Default)]
struct Source {
    files: Vec<File>,
    metadata: Metadata,
}

struct Candidate {
    source: Source,
    origin: String,
    label: Label,
    has_video: bool,
}

impl Candidate {
    fn new(origin: String, name: &str, mut source: Source) -> Self {
        let mut label = Label::parse(name);
        let mut ids = HashSet::new();
        let mut has_video = false;
        for file in source.files.iter().filter(|f| f.kind == "video") {
            has_video = true;
            if let Some(id) = code(&file.relative_path) {
                ids.insert(id);
            }
        }
        // A plain enclosing folder can still have the code in its video name.
        if label.hints.code.is_none() && ids.len() == 1 {
            label.hints.code = ids.into_iter().next();
        }
        if label.hints.code.is_none() {
            label.hints.code = source.metadata.code.clone();
        }
        if let (Some(a), Some(b)) = (&label.hints.code, &source.metadata.code) {
            if a != b {
                source.metadata = Metadata::default();
            }
        }
        Self {
            source,
            origin,
            label,
            has_video,
        }
    }

    fn base(&self) -> String {
        // Editing a sidecar should not detach history from an unnumbered work.
        let circle = self.label.hints.circle.as_ref();
        let title = folded(&self.label.title);
        format!(
            "name:{}:{title}:{}",
            title.len(),
            circle.map(|s| folded(s)).unwrap_or_default()
        )
    }
}

fn merge(key: String, mut candidates: Vec<Candidate>) -> Option<Work> {
    candidates.sort_by_key(|c| !c.has_video);
    let first = candidates.first().filter(|c| c.has_video)?;
    let code = first.label.hints.code.clone();
    let mut metadata = Metadata::default();
    let mut guesses = Metadata::default();
    let mut files = Vec::new();
    let mut fallback = None;
    for candidate in candidates {
        metadata.merge(candidate.source.metadata);
        guesses.merge(candidate.label.hints);
        if candidate.has_video && fallback.is_none() && !candidate.label.title.is_empty() {
            fallback = Some(candidate.label.title);
        }
        files.extend(candidate.source.files);
    }
    files.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    let first_video = files.iter().find(|f| f.kind == "video")?;
    for file in files.iter().filter(|f| f.kind == "video") {
        let name = stem(&file.relative_path);
        if fallback.is_some() && !name.contains(['#', '[', '【', '(']) {
            continue;
        }
        let video = Label::parse(name);
        if fallback.is_none()
            && !video.title.is_empty()
            && !video.title.chars().all(|c| c.is_ascii_digit())
            && !matches!(
                video.title.to_ascii_lowercase().as_str(),
                "movie" | "video" | "main" | "episode" | "正片" | "本篇" | "本編"
            )
        {
            fallback = Some(video.title);
        }
        guesses.merge(video.hints);
    }
    metadata.merge(guesses);
    let cover = files
        .iter()
        .filter(|file| file.kind == "image")
        .min_by_key(|file| cover_rank(&file.relative_path, metadata.cover.as_deref()))
        .map(|file| file.relative_path.clone());
    let title_from_metadata = metadata.title.is_some();
    let title = metadata
        .title
        .or(fallback)
        .or_else(|| code.clone())
        .unwrap_or_else(|| stem(&first_video.relative_path).to_owned());
    Some(Work {
        key,
        code,
        title,
        title_from_metadata,
        circle: metadata.circle,
        tags: metadata.tags,
        cover,
        files,
    })
}

// A nested work number provides a stronger boundary than a grouping directory
// (e.g. "collection/RJ.../..."). Otherwise each first-level directory is a work.
fn folder(path: &str) -> Option<&str> {
    let (first, _) = path.split_once('/')?;
    for (position, _) in path.match_indices('/') {
        let prefix = &path[..position];
        if code(prefix.rsplit('/').next()?).is_some() {
            return Some(prefix);
        }
    }
    Some(first)
}

// A selection may itself be a work containing "movie.mp4" or folders named
// after its editions. Never infer this just from a shared parent name.
fn selected_work(name: &str, files: &[File]) -> bool {
    let root_code = code(name);
    let mut plain = false;
    files.iter().filter(|f| f.kind == "video").all(|f| {
        if let Some(id) = code(&f.relative_path) {
            return root_code.as_ref() == Some(&id);
        }
        if root_code.is_some() {
            return true;
        }
        let first = f
            .relative_path
            .split_once('/')
            .map_or_else(|| stem(&f.relative_path), |(dir, _)| dir);
        let label = Label::parse(first);
        if label.title.is_empty() && label.edition {
            return true;
        }
        if !label.edition && std::mem::replace(&mut plain, true) {
            return false;
        }
        matches!(
            label.title.to_ascii_lowercase().as_str(),
            "movie" | "video" | "正片" | "本篇" | "本編"
        )
    })
}

// Some collections keep several independently numbered videos side by side
// under one category folder. Split those before merging across folders.
fn mixed_folders(files: &[File]) -> HashSet<String> {
    let mut first = HashMap::new();
    let mut mixed = HashSet::new();
    for file in files.iter().filter(|f| f.kind == "video") {
        let path = &file.relative_path;
        if let (Some(dir), Some(id)) = (folder(path), code(stem(path))) {
            if first
                .entry(dir)
                .or_insert_with(|| code(dir).unwrap_or_else(|| id.clone()))
                != &id
            {
                mixed.insert(dir.to_owned());
            }
        }
    }
    mixed
}

fn common_owner(direct: &[String]) -> Option<&str> {
    let (first, others) = direct.split_first()?;
    if others.is_empty() {
        return Some(first);
    }
    let label = Label::parse(stem(first));
    let mut unmarked = usize::from(!label.edition);
    for path in others {
        let next = Label::parse(stem(path));
        if label.hints.code != next.hints.code {
            return None;
        }
        if label.hints.code.is_none() {
            unmarked += usize::from(!next.edition);
            if label.title.is_empty()
                || label.title != next.title
                || label.hints.circle != next.hints.circle
                || unmarked > 1
            {
                return None;
            }
        }
    }
    Some(first)
}

fn sources(root: &Path, mut inventory: Inventory) -> BTreeMap<String, Source> {
    let root_name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let single = selected_work(root_name, &inventory.files);
    let mixed = mixed_folders(&inventory.files);
    let root_translation = single && translated(root_name);
    let mut result: BTreeMap<String, Source> = BTreeMap::new();
    let mut names = HashMap::new();
    let mut loose = Vec::new();
    let mut videos = HashMap::new();
    let mut direct = Vec::new();
    inventory
        .files
        .sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    for mut file in inventory.files {
        let path = &file.relative_path;
        let directory = if single {
            Some("")
        } else {
            folder(path).map(|dir| {
                if mixed.contains(dir) && code(stem(path)).is_some() {
                    path.as_str()
                } else {
                    dir
                }
            })
        };
        if file.kind == "video" {
            videos.insert(
                folded(path.rsplit_once('.').unwrap().0),
                directory.unwrap_or(path).to_owned(),
            );
        }
        if let Some(dir) = directory {
            if file.kind == "video" && root_translation {
                file.edition = Some("translated".into());
            }
            result.entry(dir.to_owned()).or_default().files.push(file);
        } else if file.kind == "video" {
            names
                .entry(folded(stem(path)))
                .and_modify(|v| *v = None)
                .or_insert_with(|| Some(path.clone()));
            direct.push(path.clone());
            result.entry(path.clone()).or_default().files.push(file);
        } else {
            loose.push(file);
        }
    }

    // A loose video can have a matching .jpg, .srt or .json alongside it.
    // An unqualified cover or work-wide description belongs only to a single work.
    let one = common_owner(&direct);
    if let Some(owner) = one {
        let label = Label::parse(stem(owner));
        if label.edition && !label.title.is_empty() {
            names
                .entry(folded(&label.title))
                .or_insert_with(|| Some(owner.to_owned()));
        }
    }
    let mut covers = HashMap::new();
    inventory.sidecars.sort_by_cached_key(|path| {
        (
            path.matches('/').count(),
            generic_metadata(path.rsplit('/').next().unwrap()).unwrap_or(4),
            path.clone(),
        )
    });
    for path in inventory.sidecars {
        let name = path.rsplit('/').next().unwrap();
        let owner = if generic_metadata(name).is_none() {
            videos
                .get(&folded(path.rsplit_once('.').unwrap().0))
                .map(String::as_str)
        } else if single {
            Some("")
        } else {
            folder(&path).or(one)
        };
        let Some(owner) = owner else { continue };
        let Some(source) = result.get_mut(owner) else {
            continue;
        };
        if let Some(metadata) = read_metadata(root, &path) {
            if let Some(cover) = &metadata.cover {
                covers.insert(folded(cover), owner.to_owned());
            }
            source.metadata.merge(metadata);
        }
    }
    for file in loose {
        let path = &file.relative_path;
        let base = stem(path);
        let owner = names
            .get(&folded(base))
            .and_then(Option::as_deref)
            .or_else(|| match file.kind.as_str() {
                "subtitle" => names.get(&folded(base.rsplit_once('.')?.0))?.as_deref(),
                "image" => covers
                    .get(&folded(path))
                    .map(String::as_str)
                    .or_else(|| one.filter(|_| cover_rank(path, None).0 < 4)),
                _ => None,
            });
        if let Some(owner) = owner {
            result.entry(owner.to_owned()).or_default().files.push(file);
        } else if code(path).is_some() {
            result.entry(path.clone()).or_default().files.push(file);
        }
    }
    result
}

pub(super) fn scan(root: &Path) -> Result<Vec<Work>, String> {
    let info = fs::symlink_metadata(root).map_err(|_| READ_ERROR)?;
    if !root.is_absolute() || linked(&info) || !info.is_dir() {
        return Err("请选择真实的音声漫画目录。".into());
    }
    let root = canonical(root).map_err(|_| READ_ERROR)?;
    let mut inventory = Inventory::default();
    inventory.walk(&root, &root, 0)?;
    let mut groups: BTreeMap<String, Vec<Candidate>> = BTreeMap::new();
    for (origin, source) in sources(&root, inventory) {
        let name = if origin.is_empty() {
            root.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
        } else if source.files.iter().any(|f| f.relative_path == origin) {
            stem(&origin)
        } else {
            origin.rsplit('/').next().unwrap()
        };
        let candidate = Candidate::new(origin.clone(), name, source);
        let key = candidate
            .label
            .hints
            .code
            .clone()
            .unwrap_or_else(|| candidate.base());
        groups.entry(key).or_default().push(candidate);
    }
    let mut works = Vec::new();
    for (key, group) in groups {
        // Without a code, two plain names alone cannot prove an identity.
        // Permit a single unmarked original next to its explicitly named versions.
        if group[0].label.hints.code.is_none()
            && (group[0].label.title.is_empty()
                || group.iter().filter(|c| !c.label.edition).count() > 1
                || group
                    .iter()
                    .filter_map(|c| c.source.metadata.circle.as_deref())
                    .collect::<HashSet<_>>()
                    .len()
                    > 1)
        {
            for source in group {
                works.extend(merge(format!("path:{}", source.origin), vec![source]));
            }
        } else {
            works.extend(merge(key, group));
        }
    }
    Ok(works)
}

use super::*;
use files::{Entry, IndexedFile};
use std::{
    fs, io,
    sync::{Condvar, LazyLock},
    time::{Instant, SystemTime},
};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use unicode_normalization::UnicodeNormalization;

#[derive(Default)]
struct Control {
    active: bool,
    paused: bool,
    stopped: bool,
    batch: u64,
    cancel: CancellationToken,
    grant: Option<PathBuf>,
}

#[derive(Default)]
pub struct ScanState {
    control: Mutex<Control>,
    wake: Condvar,
    pub(super) pending: Arc<RwLock<()>>,
    pub(super) metadata: metadata::Workers,
    pub(super) network: network::State,
}

impl ScanState {
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    pub(super) fn busy(&self) -> Fallible<bool> {
        Ok(lock(&self.control)?.active)
    }

    pub(super) fn control(&self, action: &str) -> Fallible<Value> {
        let mut state = lock(&self.control)?;
        if state.active {
            state.paused = action == "library:scanPause";
            if action == "library:scanStop" {
                state.stopped = true;
                state.cancel.cancel();
            }
            self.wake.notify_all();
        }
        Ok(Value::Null)
    }

    pub(super) fn cancellation(&self, batch: u64) -> Option<CancellationToken> {
        let state = self.control.lock().ok()?;
        // Completed scans on other roots still own their pending downloads.
        Some(if state.batch == batch {
            state.cancel.clone()
        } else {
            CancellationToken::new()
        })
    }
}

pub fn allow_scan(core: &Core, path: &Path) -> Result<(), String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err("请选择可访问的资料库目录。".into());
    }
    let mut state = lock(&core.scan.control).map_err(|e| e.to_string())?;
    state.grant = Some(path.to_owned());
    Ok(())
}

/// Called only for the fresh, random single-work directory created by the
/// native picker. An error after a work commit must preserve its source.
#[cfg(any(target_os = "ios", target_os = "android", test))]
pub fn discard_failed_import(
    core: &Core,
    work: &Path,
    files: &[PathBuf],
    previous: &Value,
) -> Result<(), String> {
    let failure = "无法核对导入目录。";
    let batch = work.parent().ok_or(failure)?;
    if batch.parent() != Some(core.data_dir.join("imports").as_path())
        || !batch
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.len() == 32 && n.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(failure.into());
    }
    let storage = canonical(&core.data_dir)
        .map_err(|_| failure)?
        .join("imports");
    if !is_bound_path(&storage) || !is_bound_path(&storage.join(batch.file_name().ok_or(failure)?))
    {
        return Err(failure.into());
    }
    let canonical = storage
        .join(batch.file_name().ok_or(failure)?)
        .join(work.file_name().ok_or(failure)?);
    if !is_bound_path(&canonical)
        || files
            .iter()
            .any(|name| name.file_name() != Some(name.as_os_str()) || classify(name).is_none())
    {
        return Err(failure.into());
    }
    let path = canonical.to_str().ok_or(failure)?;
    let db = core.db.lock().map_err(|_| failure)?;
    let tx = db.unchecked_transaction().map_err(|_| failure)?;
    tx.execute(
        "DELETE FROM library_roots WHERE path=? AND type='local' AND last_scanned_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM works WHERE root_id=library_roots.id)",
        [path],
    )
    .map_err(|_| failure)?;
    let registered: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM library_roots WHERE path=?)",
            [path],
            |r| r.get(0),
        )
        .map_err(|_| failure)?;
    if registered {
        return Ok(());
    }
    tx.execute("DELETE FROM directory_cache WHERE path=?", [path])
        .map_err(|_| failure)?;
    tx.commit().map_err(|_| failure)?;
    if core.setting("library.rootPath") == path {
        core.set_setting("library.rootPath", previous)?;
    }
    let mut control = core.scan.control.lock().map_err(|_| failure)?;
    if control.grant.as_deref() == Some(work) {
        control.grant = None;
    }
    drop(control);
    drop(db);
    // A picker only imports direct children. Preserve every unselected entry,
    // including another directory that appeared after the copy completed.
    for file in files {
        if let Err(error) = fs::remove_file(canonical.join(file)) {
            if error.kind() != io::ErrorKind::NotFound {
                return Err("无法清理未完成的导入文件。".into());
            }
        }
    }
    for dir in [canonical.as_path(), batch] {
        if let Err(error) = fs::remove_dir(dir) {
            if !matches!(
                error.kind(),
                io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::NotFound
            ) {
                return Err("无法清理未完成的导入批次。".into());
            }
        }
    }
    Ok(())
}

struct Running(Arc<Core>);
impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut control) = self.0.scan.control.lock() {
            control.active = false;
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub(super) fn canonical(path: &Path) -> io::Result<PathBuf> {
    fs::canonicalize(path)
}

#[cfg(target_os = "windows")]
pub(super) fn canonical(path: &Path) -> io::Result<PathBuf> {
    // Preserve ordinary drive and UNC names in the UI and in playback keys.
    let absolute = fs::canonicalize(path)?;
    let s = absolute.to_string_lossy();
    if let Some(tail) = s.strip_prefix(r"\\?\UNC\") {
        return Ok(PathBuf::from(format!(r"\\{tail}")));
    }
    if let Some(tail) = s
        .strip_prefix(r"\\?\")
        .filter(|p| p.as_bytes().get(1) == Some(&b':'))
    {
        return Ok(PathBuf::from(tail));
    }
    Ok(absolute)
}

/// An indexed name must still refer to the original absolute path, including
/// all of its parents. This also rejects symlinks installed after the scan.
pub fn is_bound_path(path: &Path) -> bool {
    path.is_absolute() && canonical(path).is_ok_and(|resolved| resolved == path)
}

pub(super) async fn start(core: &Arc<Core>, payload: &Value) -> Fallible<Value> {
    let Some(raw) = payload["rootPath"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(json!({"rootPath":null,"cancelled":true,"works":[],"unclassifiedPaths":[]}));
    };
    let kind = payload["rootType"].as_str().unwrap_or("local");
    if !matches!(kind, "local" | "dlsite") || !Path::new(raw).is_absolute() {
        return Err("资料库路径或来源无效。".into());
    }
    let depth = if payload["workDirectoryDepth"] == 0 {
        0
    } else {
        1
    };
    let (granted, batch) = {
        let mut state = lock(&core.scan.control)?;
        if state.active {
            return Err("上一次扫描尚未结束，请稍后重试。".into());
        }
        state.active = true;
        state.batch += 1;
        state.cancel = CancellationToken::new();
        state.stopped = false;
        state.paused = false;
        (
            state.grant.take().as_deref() == Some(Path::new(raw)),
            state.batch,
        )
    };
    let guard = Running(core.clone());
    let path = if granted {
        let p = PathBuf::from(raw);
        tokio::task::spawn_blocking(move || canonical(&p))
            .await??
            .to_str()
            .ok_or("文件夹名称编码无效。")?
            .to_owned()
    } else {
        raw.to_owned()
    };
    let root_kind = kind.to_owned();
    let root = with_catalog(core, move |core, db| {
        if Path::new(&path).starts_with(offline::directory(core)?) {
            return Err("请在离线下载中管理已保存的文件。".into());
        }
        if !granted {
            // Exact string comparison is intentional. A renderer may never broaden
            // the grant via a parent path, another mount, or a symlink alias.
            db.query_row(
                "SELECT 1 FROM library_roots WHERE path=? AND type=? AND status!='removed'",
                params![path, root_kind],
                |_| Ok(()),
            )
            .optional()?
            .ok_or("请通过目录选择器授权资料库目录。")?;
        }
        roots::register_local(db, &path, &root_kind, depth)
    })
    .await?;
    let result = network::reconnect(core, &json!({"rootId":root,"force":true})).await?;
    if result["connected"] != true {
        return Err(result["message"]
            .as_str()
            .unwrap_or("资料库目录无法访问。")
            .to_owned()
            .into());
    }
    let path = PathBuf::from(required(&result["root"]["path"], 32768)?);
    let local = kind == "local";
    tokio::task::spawn_blocking(move || {
        let core = &guard.0;
        if local {
            core.set_setting("library.rootPath", &json!(path))?;
        }
        let mut scan = Scanner {
            core,
            root,
            batch,
            base: path,
            dirs: 0,
            visited: 0,
            ignored: vec![],
            works: vec![],
            reported: Instant::now(),
        };
        let result = scan.run(depth);
        if core
            .scan
            .cancellation(batch)
            .is_some_and(|token| token.is_cancelled())
        {
            lock(&core.db)?.execute("DELETE FROM pending_metadata WHERE batch=?", [batch])?;
        }
        if result.is_err() {
            if let Ok(db) = lock(&core.db) {
                let _ = mark_remote(&db, root, Some("扫描期间资料库路径断开，已保留原有索引。"));
            }
        }
        result
    })
    .await?
}

struct Scanner<'a> {
    core: &'a Arc<Core>,
    root: u64,
    batch: u64,
    base: PathBuf,
    dirs: usize,
    visited: usize,
    ignored: Vec<PathBuf>,
    works: Vec<Value>,
    reported: Instant,
}

impl Scanner<'_> {
    fn report(&mut self, phase: &str, current: Option<&Path>) {
        if phase == "scanning"
            && current.is_some()
            && self.reported.elapsed() < Duration::from_millis(500)
        {
            return;
        }
        self.reported = Instant::now();
        self.core.emit("library:scanProgress",json!({
            "phase":phase,"rootPath":self.base,"visitedDirectories":self.dirs,"visitedFiles":self.visited,
            "worksFound":self.works.len(),"unclassifiedPaths":self.ignored.len(),"currentPath":current
        }));
    }

    fn stopped(&mut self) -> Fallible<bool> {
        let state = &self.core.scan;
        let mut control = lock(&state.control)?;
        if control.paused && !control.stopped {
            drop(control);
            self.report("paused", None);
            control = state
                .wake
                .wait_while(lock(&state.control)?, |v| v.paused && !v.stopped)
                .map_err(|_| "扫描线程已中断。")?;
            let stopped = control.stopped;
            drop(control);
            if !stopped {
                self.report("scanning", None);
            }
            return Ok(stopped);
        }
        Ok(control.stopped)
    }

    fn run(&mut self, depth: u8) -> Fallible<Value> {
        let base = self.base.clone();
        self.report("started", Some(&base));
        if canonical(&base)? != base {
            return Err("资料库目录已变更，请重新选择。".into());
        }
        if depth == 0 {
            if !self.stopped()? {
                self.folder(&base)?;
            }
        } else {
            self.dirs += 1;
            for (path, is_dir, entry) in read(&base)? {
                if self.stopped()? {
                    break;
                }
                if is_dir {
                    if let Err(err) = self.folder(&path) {
                        // A top-level work may disappear after enumeration. Never
                        // reconcile a partial work or a disconnected root.
                        if err
                            .downcast_ref::<io::Error>()
                            .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
                            && fs::symlink_metadata(&path)
                                .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
                            && fs::symlink_metadata(&base).is_ok_and(|m| m.is_dir())
                        {
                            self.ignored.push(path);
                            continue;
                        }
                        return Err(err);
                    }
                } else {
                    self.visited += 1;
                    if let Some(kind @ ("audio" | "video")) = classify(&path) {
                        let item = indexed_file(&base, &path, kind, file_size(&entry)?)?;
                        self.index_work(&path, true, &[item])?;
                    } else {
                        self.ignored.push(path.clone());
                    }
                }
                self.report("scanning", Some(&path));
            }
        }
        let stopped = self.stopped()?;
        if !stopped {
            // Only a complete, still readable scan can reconcile stale rows.
            if canonical(&base)? != base || !base.is_dir() {
                return Err("扫描期间资料库目录已变更。".into());
            }
            let ids: Vec<_> = self.works.iter().map(|w| &w["id"]).collect();
            let db = lock(&self.core.db)?;
            let tx = db.unchecked_transaction()?;
            tx.execute("DELETE FROM works WHERE root_id=? AND stable_id NOT IN (SELECT value FROM json_each(?))",
                params![self.root,serde_json::to_string(&ids)?])?;
            tx.execute(
                "UPDATE library_roots SET last_scanned_at=?1,last_seen_at=?1,updated_at=?1,
                status='available',last_error=NULL WHERE id=?2 AND status!='removed'",
                params![now(), self.root],
            )?;
            tx.commit()?;
        }
        self.report("completed", None);
        self.ignored.sort();
        let mut response =
            json!({"rootPath":base,"cancelled":false,"unclassifiedPaths":self.ignored});
        response["works"] = Value::Array(std::mem::take(&mut self.works));
        if stopped {
            response["stopped"] = json!(true);
        }
        Ok(response)
    }

    fn folder(&mut self, work: &Path) -> Fallible<()> {
        let mut files = Vec::new();
        let mut stack = vec![work.to_path_buf()];
        while let Some(dir) = stack.pop() {
            if self.stopped()? {
                return Ok(());
            }
            self.dirs += 1;
            self.report("scanning", Some(&dir));
            let items = read(&dir)?;
            let leaf = items.iter().all(|(_, is_dir, _)| !*is_dir);
            let mtime = if leaf { Some(modified(&dir)?) } else { None };
            let mut local = Vec::new();
            for (path, is_dir, entry) in items {
                if self.stopped()? {
                    return Ok(());
                }
                if is_dir {
                    stack.push(path);
                    continue;
                }
                self.visited += 1;
                if let Some(kind) = classify(&path) {
                    let size = file_size(&entry)?;
                    self.report("scanning", Some(&path));
                    local.push((path, kind, size));
                } else {
                    self.ignored.push(path);
                }
            }
            let cached = if let Some(time) = &mtime {
                let db = lock(&self.core.db)?;
                db.query_row(
                    "SELECT files FROM directory_cache WHERE path=? AND modified=?",
                    params![dir.to_str(), time],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
                .and_then(|s| serde_json::from_str::<Vec<IndexedFile>>(&s).ok())
            } else {
                None
            };
            // In-place edits can change file sizes without touching directory mtime.
            if let Some(mut entries) = cached.filter(|cache| {
                cache.len() == local.len()
                    && cache.iter().zip(&local).all(|(entry, (path, kind, size))| {
                        Path::new(&entry.path) == path && entry.kind == *kind && entry.size == *size
                    })
            }) {
                for item in &mut entries {
                    item.relative = relative(work, Path::new(&item.path))?;
                }
                files.extend(entries);
                continue;
            }
            let first = files.len();
            for (path, kind, size) in local {
                if self.stopped()? {
                    return Ok(());
                }
                files.push(indexed_file(work, &path, kind, size)?);
            }
            if let Some(time) = mtime {
                if time != modified(&dir)? {
                    return Err("扫描期间目录发生变化，请重新扫描。".into());
                }
                let data = serde_json::to_string(&files[first..])?;
                lock(&self.core.db)?.execute(
                    "INSERT OR REPLACE INTO directory_cache VALUES (?,?,?)",
                    params![dir.to_str(), time, data],
                )?;
            }
        }
        if !files.is_empty() && !self.stopped()? {
            files.sort_by(|a, b| a.relative.cmp(&b.relative));
            self.index_work(work, false, &files)?;
        }
        Ok(())
    }

    fn index_work(&mut self, work: &Path, single: bool, files: &[IndexedFile]) -> Fallible<()> {
        static RJ: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new("(?i)RJ[0-9]+").unwrap());
        let kind = if single { "single_file" } else { "folder" };
        let id = format!(
            "local:root-{}:{kind}:{}",
            self.root,
            encode(&relative(&self.base, work)?)
        );
        let name = work
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("作品名称编码无效。")?;
        let title = if single {
            work.file_stem().and_then(|s| s.to_str()).unwrap_or(name)
        } else {
            name
        };
        let rj = RJ.find(name).map(|s| s.as_str().to_ascii_uppercase());
        let plain = RJ.replace_all(name, "");
        let language = if plain.chars().any(|c| matches!(c, '\u{3040}'..='\u{30ff}')) {
            "ja"
        } else if plain.chars().any(|c| matches!(c, '\u{4e00}'..='\u{9fff}')) {
            "zh"
        } else if plain.chars().any(|c| c.is_ascii_alphabetic()) {
            "en"
        } else {
            "unknown"
        };
        let entry = Entry {
            id: &id,
            root: self.root,
            base: work.to_str().ok_or("路径无效。")?,
            title: Some(title),
            kind,
            language,
            rj: rj.as_deref(),
            cover: cover(files),
            files,
            remote: None,
        };
        let (card, queued) = {
            let db = lock(&self.core.db)?;
            let tx = db.unchecked_transaction()?;
            let row = files::store(&tx, entry, false)?;
            let card = files::single(self.core, &tx, row)?;
            let queued =
                card["metadataJson"].is_null() && rj.as_deref().is_some_and(metadata::valid);
            if queued {
                tx.execute(
                    "INSERT OR IGNORE INTO pending_metadata(work_id,batch) VALUES(?,?)",
                    params![row, self.batch],
                )?;
            }
            tx.commit()?;
            (card, queued)
        };
        self.core.emit("library:workFound", card.clone());
        if queued {
            metadata::wake(self.core);
        }
        self.works.push(card);
        Ok(())
    }
}

fn encode(s: &str) -> String {
    const COMPONENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(&s.nfc().collect::<String>(), COMPONENT).to_string()
}

fn relative(root: &Path, path: &Path) -> Fallible<String> {
    let rel = path
        .strip_prefix(root)?
        .to_str()
        .ok_or("文件名编码无效。")?;
    Ok(if rel.is_empty() {
        ".".to_string()
    } else {
        rel.replace(std::path::MAIN_SEPARATOR, "/")
    })
}

pub fn classify(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "wav" | "mp3" | "flac" | "m4a" | "ogg" => Some("audio"),
        "mp4" | "webm" | "mkv" => Some("video"),
        "jpg" | "jpeg" | "png" | "webp" | "gif" => Some("image"),
        "srt" | "vtt" | "lrc" | "ass" => Some("subtitle"),
        _ => None,
    }
}

fn cover(files: &[IndexedFile]) -> Option<&str> {
    let images = files.iter().filter(|f| f.kind == "image");
    images
        .clone()
        .find(|f| {
            let stem = Path::new(&f.path)
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            ["cover", "folder", "main", "package", "jacket"]
                .iter()
                .any(|k| stem.contains(k))
        })
        .or_else(|| images.clone().find(|f| !f.relative.contains(['\\', '/'])))
        .or_else(|| images.max_by_key(|f| f.size))
        .map(|f| f.path.as_str())
}

fn retry<T>(f: impl Fn() -> io::Result<T>) -> io::Result<T> {
    for delay in [25, 50, 100] {
        match f() {
            Ok(v) => return Ok(v),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return Err(e),
            Err(_) => std::thread::sleep(Duration::from_millis(delay)),
        }
    }
    f()
}

fn read(path: &Path) -> Fallible<Vec<(PathBuf, bool, fs::DirEntry)>> {
    // Never traverse a nested symlink, including one swapped in after reading
    // its parent. A failed read aborts before the old index can be reconciled.
    let mut entries = retry(|| {
        if fs::symlink_metadata(path)?.file_type().is_symlink() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut out = Vec::new();
        for next in fs::read_dir(path)? {
            let entry = next?;
            let kind = entry.file_type()?;
            if kind.is_file() || kind.is_dir() {
                if entry.file_name().to_str().is_none() {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                out.push((entry.path(), kind.is_dir(), entry));
            }
        }
        Ok(out)
    })?;
    entries.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    Ok(entries)
}

fn modified(dir: &Path) -> Fallible<String> {
    let time = retry(|| fs::symlink_metadata(dir)?.modified())?;
    Ok(match time.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(delta) => delta.as_nanos().to_string(),
        Err(before) => format!("-{}", before.duration().as_nanos()),
    })
}

fn file_size(entry: &fs::DirEntry) -> Fallible<u64> {
    // DirEntry::metadata does not follow symlinks and can reuse the size
    // returned by directory enumeration on Windows, including network shares.
    let info = retry(|| entry.metadata())?;
    if !info.is_file() {
        return Err("媒体路径已变更，请重试。".into());
    }
    Ok(info.len())
}

fn indexed_file(base: &Path, path: &Path, kind: &str, size: u64) -> Fallible<IndexedFile> {
    Ok(IndexedFile {
        kind: kind.to_owned(),
        path: path.to_str().ok_or("文件名编码无效。")?.to_owned(),
        relative: relative(base, path)?,
        size,
        ..Default::default()
    })
}

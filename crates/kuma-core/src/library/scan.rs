use super::*;
use files::{Entry, IndexedFile};
use std::{
    collections::{HashMap, HashSet},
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
    finished: CancellationToken,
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

    pub(super) fn control(&self, action: &str, batch: Option<u64>) -> Fallible<Value> {
        let mut state = lock(&self.control)?;
        if state.active && batch.is_none_or(|id| state.batch == id) {
            state.paused = action == "library:scanPause";
            if action == "library:scanStop" {
                state.stopped = true;
                state.cancel.cancel();
            }
            self.wake.notify_all();
        }
        Ok(Value::Null)
    }

    pub(super) fn stopped(&self, mut report_pause: impl FnMut(bool)) -> Fallible<bool> {
        let control = lock(&self.control)?;
        if !control.paused || control.stopped {
            return Ok(control.stopped);
        }
        drop(control);
        report_pause(true);
        let stopped = self
            .wake
            .wait_while(lock(&self.control)?, |v| v.paused && !v.stopped)
            .map_err(|_| "扫描线程已中断。")?
            .stopped;
        if !stopped {
            report_pause(false);
        }
        Ok(stopped)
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
    directories: &[PathBuf],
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
    // Only remove reserved files and empty parents we created. Validate
    // the full relative manifest before touching the catalog or the copy.
    if !is_bound_path(&canonical)
        || files.iter().any(|file| classify(file).is_none())
        || files.iter().chain(directories).any(|name| {
            name.as_os_str().is_empty()
                || name
                    .components()
                    .any(|part| !matches!(part, std::path::Component::Normal(_)))
                || !is_bound_path(canonical.join(name).parent().unwrap())
        })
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
    imports::clear_cache(&tx, &canonical).map_err(|_| failure)?;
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
    // Preserve every unselected entry, including files added during copying.
    for file in files {
        if let Err(error) = fs::remove_file(canonical.join(file)) {
            if error.kind() != io::ErrorKind::NotFound {
                return Err("无法清理未完成的导入文件。".into());
            }
        }
    }
    for dir in directories
        .iter()
        .rev()
        .map(|p| canonical.join(p))
        .chain([canonical.clone(), batch.to_owned()])
    {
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

pub(super) struct Running {
    pub(super) core: Arc<Core>,
    pub(super) batch: u64,
    cancel: CancellationToken,
}
impl Running {
    pub(super) fn begin(core: &Arc<Core>, path: Option<&Path>) -> Fallible<(Arc<Self>, bool)> {
        let mut state = lock(&core.scan.control)?;
        if state.active {
            return Err("上一次扫描尚未结束，请稍后重试。".into());
        }
        state.active = true;
        state.batch += 1;
        state.cancel = CancellationToken::new();
        state.finished = CancellationToken::new();
        state.stopped = false;
        state.paused = false;
        let granted = path.is_some_and(|path| state.grant.take().as_deref() == Some(path));
        let guard = Arc::new(Self {
            core: core.clone(),
            batch: state.batch,
            cancel: state.cancel.clone(),
        });
        Ok((guard, granted))
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut control) = self.core.scan.control.lock() {
            control.active = false;
            control.finished.cancel();
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn canonical(path: &Path) -> io::Result<PathBuf> {
    fs::canonicalize(path)
}

#[cfg(target_os = "windows")]
pub fn canonical(path: &Path) -> io::Result<PathBuf> {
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
    // A stop command can finish before its worker has unwound. Accept an
    // immediate rescan without admitting two writers or reusing a batch.
    let stopping = {
        let state = lock(&core.scan.control)?;
        (state.active && state.stopped).then(|| state.finished.clone())
    };
    if let Some(finished) = stopping {
        finished.cancelled().await;
    }
    let (guard, granted) = Running::begin(core, Some(Path::new(raw)))?;
    run(guard, raw, kind, depth, granted, None).await
}

pub(super) async fn run(
    guard: Arc<Running>,
    raw: &str,
    kind: &str,
    depth: u8,
    granted: bool,
    expected_import: Option<HashMap<PathBuf, u64>>,
) -> Fallible<Value> {
    let core = &guard.core;
    let batch = guard.batch;
    let stopped = || json!({"rootPath":null,"cancelled":false,"stopped":true,"works":[],"unclassifiedPaths":[]});
    // Publish the batch before any filesystem wait, so even a stop during
    // reconnect can target this request without touching a newer scan.
    core.emit(
        "library:scanProgress",
        json!({
            "phase":"started","batch":batch,"rootPath":raw,"visitedDirectories":0,
            "visitedFiles":0,"worksFound":0,"unclassifiedPaths":0,"currentPath":raw
        }),
    );
    let path = if granted {
        let p = PathBuf::from(raw);
        let Some(path) = guard
            .cancel
            .run_until_cancelled(
                async move { tokio::task::spawn_blocking(move || canonical(&p)).await },
            )
            .await
        else {
            return Ok(stopped());
        };
        path??.to_str().ok_or("文件夹名称编码无效。")?.to_owned()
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
            let (id, saved_depth) = db.query_row(
                "SELECT id,depth FROM library_roots WHERE path=? AND type=? AND status!='removed'",
                params![path, root_kind],
                |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u8>(1)?)),
            )
            .optional()?
            .ok_or("请通过目录选择器授权资料库目录。")?;
            // Registering again would mark an offline source available even
            // when the user stops before we have checked the share.
            if saved_depth == depth {
                return Ok(id);
            }
        }
        roots::register_local(db, &path, &root_kind, depth)
    })
    .await?;
    let request = json!({"rootId":root,"force":true});
    let Some(result) = network::reconnect_cancellable(core, &request, &guard.cancel).await? else {
        return Ok(stopped());
    };
    if guard.cancel.is_cancelled() {
        return Ok(stopped());
    }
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
        let core = &guard.core;
        if local {
            core.set_setting("library.rootPath", &json!(path))?;
        }
        {
            let db = lock(&core.db)?;
            let store = lock(&core.store)?;
            crate::queue_history::recover(&db, &store, Some(root))
                .map_err(|_| "无法恢复上次扫描的播放队列，请稍后重试。")?;
        }
        let mut scan = Scanner {
            source: identity::Source::load(core, root, &path)?,
            core,
            root,
            batch,
            base: path,
            expected_import,
            dirs: 0,
            visited: 0,
            ignored: vec![],
            works: vec![],
            replacements: vec![],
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
        if let Err(error) = &result {
            if let Ok(db) = lock(&core.db) {
                let reason = if error.to_string() == identity::CHANGED {
                    let _ = db.execute(
                        "INSERT OR IGNORE INTO local_source_conflicts(root_id) VALUES(?)",
                        [root],
                    );
                    identity::CHANGED
                } else {
                    "扫描期间资料库路径断开，已保留原有索引。"
                };
                let _ = mark_remote(&db, root, Some(reason));
            }
        }
        result
    })
    .await?
}

struct Scanner<'a> {
    source: identity::Source,
    core: &'a Arc<Core>,
    root: u64,
    batch: u64,
    base: PathBuf,
    expected_import: Option<HashMap<PathBuf, u64>>,
    dirs: usize,
    visited: usize,
    ignored: Vec<PathBuf>,
    works: Vec<Value>,
    replacements: Vec<(PathBuf, bool, Vec<IndexedFile>)>,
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
            "phase":phase,"batch":self.batch,"rootPath":self.base,"visitedDirectories":self.dirs,"visitedFiles":self.visited,
            "worksFound":self.works.len(),"unclassifiedPaths":self.ignored.len(),"currentPath":current
        }));
    }

    fn stopped(&mut self) -> Fallible<bool> {
        self.core.scan.stopped(|paused| {
            self.report(if paused { "paused" } else { "scanning" }, None);
        })
    }

    fn run(&mut self, depth: u8) -> Fallible<Value> {
        let base = self.base.clone();
        self.source.check(self.core, &base)?;
        if canonical(&base)? != base {
            return Err("资料库目录已变更，请重新选择。".into());
        }
        let mut recovery_stamp = None;
        if depth == 0 {
            if !self.stopped()? {
                self.folder(&base)?;
            }
        } else {
            self.dirs += 1;
            let stamp = modified(&base)?;
            let entries = read(&base)?;
            let mut vanished = HashSet::new();
            let mut empty = Vec::new();
            for (path, is_dir, entry) in &entries {
                if self.stopped()? {
                    break;
                }
                let before = self.works.len() + self.replacements.len();
                if let Err(err) = self.visit(path, *is_dir, entry) {
                    // A top-level work may disappear after enumeration. Never
                    // reconcile a partial work or a disconnected root.
                    if err
                        .downcast_ref::<io::Error>()
                        .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
                        && fs::symlink_metadata(path)
                            .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
                        && fs::symlink_metadata(&base).is_ok_and(|m| m.is_dir())
                    {
                        vanished.insert(path.clone());
                        continue;
                    }
                    return Err(err);
                }
                if *is_dir && before == self.works.len() + self.replacements.len() {
                    empty.push(path.as_path());
                }
                self.report("scanning", Some(path));
            }
            if !self.stopped()? {
                let current = modified(&base)?;
                if stamp != current
                    || !vanished.is_empty()
                    || !self.replacements.is_empty()
                    || self.previously_indexed(&empty)?
                {
                    self.recover_renames(entries, &mut vanished)?;
                    recovery_stamp = Some(current);
                }
            }
            self.ignored.extend(vanished);
        }
        // A second change can invalidate the retry itself. Check before
        // overwriting an identity as well as before deleting unmatched rows.
        let check_recovery = || -> Fallible<()> {
            if let Some(stamp) = &recovery_stamp {
                if *stamp != modified(&base)? {
                    return Err("扫描期间目录发生变化，请重新扫描。".into());
                }
            }
            Ok(())
        };
        // If A moved to Z and another A was added before this scan, Z must
        // reclaim the old ID before we process the replacement at A.
        for (work, single, files) in std::mem::take(&mut self.replacements) {
            if self.stopped()? {
                break;
            }
            check_recovery()?;
            self.index_work(&work, single, files, true)?;
        }
        let stopped = self.stopped()?;
        if !stopped {
            // Only a complete, still readable scan can reconcile stale rows.
            check_recovery()?;
            if canonical(&base)? != base || !base.is_dir() {
                return Err("扫描期间资料库目录已变更。".into());
            }
            self.source.check(self.core, &base)?;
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
        self.ignored.sort();
        self.ignored.dedup();
        self.report("completed", None);
        let mut response =
            json!({"rootPath":base,"cancelled":false,"unclassifiedPaths":self.ignored});
        response["works"] = Value::Array(std::mem::take(&mut self.works));
        if stopped {
            response["stopped"] = json!(true);
        }
        Ok(response)
    }

    // A rename can leave an empty or notes-only folder at the old path.
    // Check these names in one indexed query even on coarse-timestamp shares.
    fn previously_indexed(&self, empty: &[&Path]) -> Fallible<bool> {
        if empty.is_empty() {
            return Ok(false);
        }
        let paths = serde_json::to_string(empty)?;
        let db = lock(&self.core.db)?;
        let mut query = db.prepare_cached(
            "SELECT 1 FROM works WHERE root_id=? AND work_path IN (SELECT value FROM json_each(?)) LIMIT 1",
        )?;
        Ok(query.exists(params![self.root, paths])?)
    }

    fn visit(&mut self, path: &Path, is_dir: bool, entry: &fs::DirEntry) -> Fallible<()> {
        if is_dir {
            return self.folder(path);
        }
        self.visited += 1;
        if let Some(kind @ ("audio" | "video")) = classify(path) {
            let item = indexed_file(&self.base, path, kind, file_info(entry, kind)?)?;
            self.index_work(path, true, vec![item], false)?;
        } else {
            self.ignored.push(path.to_owned());
        }
        Ok(())
    }

    // A work may have moved to a new name after enumeration, even if another
    // file already occupies its old path. Retry once before reconciling IDs.
    fn recover_renames(
        &mut self,
        entries: Vec<(PathBuf, bool, fs::DirEntry)>,
        vanished: &mut HashSet<PathBuf>,
    ) -> Fallible<()> {
        let mut old: HashMap<_, _> = entries
            .into_iter()
            .map(|(path, dir, entry)| (path, (dir, entry)))
            .collect();
        // A deferred replacement can itself have moved. Use a fresh listing,
        // never the file identities captured under its previous name.
        let pending: HashSet<_> = std::mem::take(&mut self.replacements)
            .into_iter()
            .map(|(path, _, _)| path)
            .collect();
        let first_retry = self.works.len();
        let mut unchanged = HashMap::new();
        let mut changed = Vec::new();
        let mut replacements = Vec::new();
        let retry = read(&self.base)?;
        for (path, dir, entry) in &retry {
            let path = path.as_path();
            let dir = *dir;
            if self.stopped()? {
                break;
            }
            let returned = vanished.remove(path);
            if pending.contains(path) {
                replacements.push((path, dir, entry));
            } else if let Some((was_dir, before)) = old.remove(path).filter(|_| !returned) {
                if dir == was_dir && same_entry(&before, entry) {
                    unchanged.insert(path, (dir, entry));
                } else {
                    changed.push((path, dir, entry));
                }
            } else {
                self.visit(path, dir, entry)?;
            }
        }
        // A -> Z followed by B -> A must reclaim A's ID at Z before
        // re-reading A. Trust a confirmed move over directory entry hints.
        let recovered: HashSet<_> = self.works[first_retry..].iter().map(|w| &w["id"]).collect();
        for work in &self.works[..first_retry] {
            if recovered.contains(&work["id"]) {
                let path = Path::new(work["rootPaths"][0].as_str().ok_or("路径无效。")?);
                if let Some((path, (dir, entry))) = unchanged.remove_entry(path) {
                    changed.push((path, dir, entry));
                }
            }
        }
        for (path, dir, entry) in changed.into_iter().chain(replacements) {
            if self.stopped()? {
                break;
            }
            self.visit(path, dir, entry)?;
        }
        // Drop the cards for removed or re-read paths, keeping the latest card
        // for a moved identity even if its original path was reused.
        let stopped = self.stopped()?;
        let recovered = self.works.split_off(first_retry);
        let ids: HashSet<_> = recovered.iter().map(|w| &w["id"]).collect();
        self.works.retain(|w| {
            !ids.contains(&w["id"])
                && (stopped
                    || w["rootPaths"][0]
                        .as_str()
                        .is_some_and(|p| unchanged.contains_key(Path::new(p))))
        });
        self.works.extend(recovered);
        // A coarse timestamp may hide a second rename. Only if old rows are
        // still at risk, verify the top-level listing before replacing them.
        if !stopped {
            let indexed: usize = lock(&self.core.db)?.query_row(
                "SELECT count(*) FROM works WHERE root_id=?",
                [self.root],
                |r| r.get(0),
            )?;
            if !self.replacements.is_empty() || indexed > self.works.len() {
                let live = read(&self.base)?;
                if live.len() != retry.len()
                    || retry
                        .iter()
                        .zip(live)
                        .any(|((p, dir, entry), (path, is_dir, current))| {
                            p != &path || *dir != is_dir || !same_entry(entry, &current)
                        })
                {
                    return Err("扫描期间目录发生变化，请重新扫描。".into());
                }
            }
        }
        Ok(())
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
                    let size = file_info(&entry, kind)?;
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
                        Path::new(&entry.path) == path
                            && entry.kind == *kind
                            && entry.size == size.0
                    })
            }) {
                for (item, (_, _, (_, identity))) in entries.iter_mut().zip(local) {
                    item.identity = identity;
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
        // Only the picker supplies a manifest. Files can change between its
        // last copy and this scan, so check the rows before committing any.
        if let Some(expected) = &self.expected_import {
            if files.len() != expected.len()
                || files
                    .iter()
                    .any(|f| expected.get(Path::new(&f.relative)) != Some(&f.size))
            {
                return Err("导入文件已变化，请重新选择。".into());
            }
        }
        #[cfg(any(target_os = "ios", target_os = "android", test))]
        if work == self.base && self.expected_import.is_none() {
            imports::verify_rescan(self.core, work, &files)?;
        }
        if !files.is_empty() && !self.stopped()? {
            files.sort_by(|a, b| a.relative.cmp(&b.relative));
            self.index_work(work, false, files, false)?;
        }
        Ok(())
    }

    fn index_work(
        &mut self,
        work: &Path,
        single: bool,
        files: Vec<IndexedFile>,
        retry: bool,
    ) -> Fallible<()> {
        static RJ: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new("(?i)RJ[0-9]+").unwrap());
        let kind = if single { "single_file" } else { "folder" };
        let relative = relative(&self.base, work)?;
        let id = format!(
            "local:root-{}:{kind}:{}{}",
            self.root,
            self.source.scope,
            encode(&relative)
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
            cover: cover(&files),
            files: &files,
            remote: None,
        };
        let manifest = identity::Manifest::read(work, single, &files)?;
        self.source.check(self.core, &self.base)?;
        let (card, queued, moves, history_commit) = {
            let db = lock(&self.core.db)?;
            let tx = db.unchecked_transaction()?;
            let Some((row, moves)) = manifest.store(&tx, entry, &relative, retry, &self.source)?
            else {
                self.replacements.push((work.to_owned(), single, files));
                return Ok(());
            };
            let card = files::single(self.core, &tx, row)?;
            let queued =
                card["metadataJson"].is_null() && rj.as_deref().is_some_and(metadata::valid);
            if queued {
                tx.execute(
                    "INSERT OR IGNORE INTO pending_metadata(work_id,batch) VALUES(?,?)",
                    params![row, self.batch],
                )?;
            }
            let renames = moves.history;
            let history_commit = if renames.is_empty() {
                tx.commit()?;
                Ok(())
            } else {
                // Hold the catalog and queue locks in that order until both
                // commits have been attempted.
                let store = lock(&self.core.store)?;
                let id = card["id"].as_str().ok_or("作品编号无效。")?;
                let history = renames.stage(&tx, &store, id, None)?;
                tx.commit()?;
                history.commit()
            };
            (card, queued, moves.files, history_commit)
        };
        let mut found = card.clone();
        if !moves.is_empty() {
            // The renderer may still have the old directory open. Only this
            // notification needs the move, never an ordinary catalog read.
            found["localTrackRenames"] = json!(moves);
        }
        self.core.emit("library:workFound", found);
        if queued {
            metadata::wake(self.core);
        }
        self.works.push(card);
        // A failed queue commit is recoverable. The catalog move has already
        // committed, so tell the live decoder before returning the scan error.
        history_commit?;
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

// Compare the two cheap directory snapshots, without statting every file
// on a share. Actual work and progress binding still uses Manifest::store.
#[cfg(unix)]
fn same_entry(before: &fs::DirEntry, after: &fs::DirEntry) -> bool {
    use std::os::unix::fs::DirEntryExt;
    before.ino() != 0 && before.ino() == after.ino()
}

#[cfg(not(unix))]
fn same_entry(before: &fs::DirEntry, after: &fs::DirEntry) -> bool {
    let stamp = |entry: &fs::DirEntry| {
        let meta = entry.metadata().ok()?;
        Some((meta.created().ok()?, meta.modified().ok()?, meta.len()))
    };
    stamp(before).is_some_and(|s| Some(s) == stamp(after))
}

fn modified(dir: &Path) -> Fallible<String> {
    let time = retry(|| fs::symlink_metadata(dir)?.modified())?;
    Ok(match time.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(delta) => delta.as_nanos().to_string(),
        Err(before) => format!("-{}", before.duration().as_nanos()),
    })
}

fn file_info(entry: &fs::DirEntry, kind: &str) -> Fallible<(u64, Option<String>)> {
    // DirEntry::metadata does not follow symlinks and can reuse the size
    // returned by directory enumeration on Windows, including network shares.
    let info = retry(|| entry.metadata())?;
    if !info.is_file() {
        return Err("媒体路径已变更，请重试。".into());
    }
    Ok((info.len(), identity::track(&entry.path(), &info, kind)))
}

fn indexed_file(
    base: &Path,
    path: &Path,
    kind: &str,
    (size, identity): (u64, Option<String>),
) -> Fallible<IndexedFile> {
    Ok(IndexedFile {
        kind: kind.to_owned(),
        path: path.to_str().ok_or("文件名编码无效。")?.to_owned(),
        relative: relative(base, path)?,
        size,
        identity,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cover_prefers_named_images_then_root_then_largest() {
        let file = |kind: &str, relative: &str, size| IndexedFile {
            kind: kind.into(),
            path: format!("album/{relative}"),
            relative: relative.into(),
            size,
            ..Default::default()
        };
        assert_eq!(cover(&[]), None);
        let mut files = vec![file("audio", "cover.mp3", 9_000)];
        assert_eq!(cover(&files), None);

        files.extend([
            file("image", "covers/small.png", 100),
            file("image", "images/large.jpg", 900),
            file("image", r"images\medium.png", 200),
        ]);
        assert_eq!(cover(&files), Some("album/images/large.jpg"));

        files.push(file("image", "sample.jpg", 80));
        assert_eq!(cover(&files), Some("album/sample.jpg"));

        files.push(file("image", "images/Front-CoVeR.jpg", 50));
        assert_eq!(cover(&files), Some("album/images/Front-CoVeR.jpg"));
    }

    #[test]
    fn classify_uses_the_final_extension_case_insensitively() {
        for (kind, extensions) in [
            ("audio", &["WAV", "mp3", "flac", "m4a", "ogg"][..]),
            ("video", &["MP4", "webm", "mkv"]),
            ("image", &["jpg", "jpeg", "PNG", "webp", "gif"]),
            ("subtitle", &["srt", "vtt", "LrC", "ass"]),
        ] {
            for extension in extensions {
                let path = format!("album/track.01.{extension}");
                assert_eq!(classify(Path::new(&path)), Some(kind), "{path}");
            }
        }
        for path in ["readme.txt", "track.mp3.bak", "album.wav/track", ".jpg"] {
            assert_eq!(classify(Path::new(path)), None, "{path}");
        }
    }
}

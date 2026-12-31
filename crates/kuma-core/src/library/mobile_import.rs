//! Only the native picker supplies files. Copy and index under the same scan
//! guard so a pause or stop survives the transition between the two stages.
use super::*;
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read, Write},
    time::Instant,
};

const DUPLICATE: &str = "所选文件中有重名文件，请分批导入或先重命名。";

struct Staged {
    work: PathBuf,
    created: Vec<PathBuf>,
    previous: Value,
}

impl Staged {
    fn discard(&self, core: &Core) -> Result<(), String> {
        discard_failed_import(core, &self.work, &self.created, &self.previous)
    }
}

struct Progress<'a> {
    job: &'a scan::Running,
    total: usize,
    files: usize,
    bytes: u64,
    reported: Option<Instant>,
}

impl Progress<'_> {
    fn report(&mut self, paused: bool) {
        self.reported = Some(Instant::now());
        self.job.core.emit("library:scanProgress", json!({
            "phase": if paused { "paused" } else if self.total == 0 { "preparing" } else { "copying" },
            "batch": self.job.batch, "rootPath": "", "visitedDirectories": 0,
            "visitedFiles": self.files, "totalFiles": self.total, "copiedBytes": self.bytes,
            "worksFound": 0, "unclassifiedPaths": 0, "currentPath": null,
        }));
    }

    fn stopped(&mut self) -> Fallible<bool> {
        if self
            .reported
            .is_none_or(|at| at.elapsed() >= Duration::from_millis(250))
        {
            self.report(false);
        }
        self.job.core.scan.stopped(|paused| self.report(paused))
    }

    fn copy<T>(
        &mut self,
        staged: &mut Staged,
        files: Vec<(PathBuf, T)>,
        source: impl Fn(T, &Path) -> Result<Option<File>, String>,
    ) -> Fallible<bool> {
        let mut buffer = vec![0; 256 * 1024];
        self.total = files.len();
        self.report(false);
        for (name, file) in files {
            if self.stopped()? {
                return Ok(false);
            }
            let destination = staged.work.join(&name);
            let mut output = File::create_new(&destination).map_err(|e| match e.kind() {
                io::ErrorKind::AlreadyExists => DUPLICATE.to_owned(),
                _ => e.to_string(),
            })?;
            staged.created.push(name);
            // iOS can move its disposable picker copy onto our reservation.
            // Android and other providers stream from the supplied handle.
            if let Some(mut input) = source(file, &destination)? {
                loop {
                    if self.stopped()? {
                        return Ok(false);
                    }
                    let read = match input.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => n,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e.into()),
                    };
                    // A provider read may have blocked while the user stopped.
                    if self.stopped()? {
                        return Ok(false);
                    }
                    output.write_all(&buffer[..read])?;
                    self.bytes += read as u64;
                    if self.bytes == read as u64 {
                        self.report(false);
                    }
                }
            }
            self.files += 1;
        }
        Ok(!self.stopped()?)
    }
}

fn stage<T>(
    job: &scan::Running,
    selected: Vec<T>,
    name_of: impl Fn(&T) -> Result<PathBuf, String>,
    source: impl Fn(T, &Path) -> Result<Option<File>, String>,
) -> Fallible<Option<Staged>> {
    let mut progress = Progress {
        job,
        total: 0,
        files: 0,
        bytes: 0,
        reported: None,
    };
    let mut files = Vec::with_capacity(selected.len());
    let mut names = HashSet::new();
    for file in selected {
        if progress.stopped()? {
            return Ok(None);
        }
        let name = name_of(&file)?;
        if name.file_name() != Some(name.as_os_str()) {
            return Err("文件名无效。".into());
        }
        if classify(&name).is_some() {
            if !names.insert(name.clone()) {
                return Err(DUPLICATE.into());
            }
            files.push((name, file));
        }
    }
    let title = files
        .iter()
        .find(|(name, _)| matches!(classify(name), Some("audio" | "video")))
        .and_then(|(name, _)| name.file_stem())
        .filter(|name| *name != "." && *name != ".." && name.to_str().is_some())
        .ok_or("请选择音频或视频，可以同时选择封面和字幕。")?;
    let storage = job.core.data_dir.join("imports");
    fs::create_dir_all(&storage)?;
    let batch = storage.join(format!("{:032x}", rand::random::<u128>()));
    fs::create_dir(&batch)?;
    let work = batch.join(title);
    if let Err(e) = fs::create_dir(&work) {
        let _ = fs::remove_dir(batch);
        return Err(e.into());
    }
    let mut staged = Staged {
        work,
        created: Vec::with_capacity(files.len()),
        previous: job.core.setting("library.rootPath"),
    };
    match progress.copy(&mut staged, files, source) {
        Ok(true) => Ok(Some(staged)),
        other => {
            staged.discard(&job.core)?;
            other.map(|_| None)
        }
    }
}

pub async fn import_files<T: Send + 'static>(
    core: &Arc<Core>,
    selected: Vec<T>,
    name_of: impl Fn(&T) -> Result<PathBuf, String> + Send + 'static,
    source: impl Fn(T, &Path) -> Result<Option<File>, String> + Send + 'static,
) -> Result<Value, String> {
    let (job, _) = scan::Running::begin(core, None).map_err(|e| e.to_string())?;
    let copy = job.clone();
    let staged = tokio::task::spawn_blocking(move || stage(&copy, selected, name_of, source))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let stopped = || json!({"stopped":true,"cancelled":false,"rootPath":null,"works":[],"unclassifiedPaths":[]});
    let Some(staged) = staged else {
        return Ok(stopped());
    };
    let result = match staged.work.to_str() {
        Some(path) => scan::run(job.clone(), path, "local", 0, true).await,
        None => Err("文件夹名称编码无效。".into()),
    };
    if result.as_ref().is_ok_and(|value| {
        value["stopped"] != true
            || value["works"]
                .as_array()
                .is_some_and(|works| !works.is_empty())
    }) {
        return result.map_err(|e| e.to_string());
    }
    // A stopped, empty scan may already have registered its root. Undo that
    // registration before releasing the guard, never a committed work.
    tokio::task::spawn_blocking(move || staged.discard(&job.core))
        .await
        .map_err(|e| e.to_string())??;
    result.map(|_| stopped()).map_err(|e| e.to_string())
}

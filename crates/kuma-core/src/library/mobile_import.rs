//! Only the native picker supplies files. Copy and index under the same scan
//! guard so a pause or stop survives the transition between the two stages.
use super::*;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    time::Instant,
};

const DUPLICATE: &str = "所选文件中有重名文件，请分批导入或先重命名。";

struct Staged {
    work: PathBuf,
    created: Vec<PathBuf>,
    expected: HashMap<PathBuf, u64>,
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
        let mut sizes = Vec::with_capacity(files.len());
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
            // A provider may have blocked while the user stopped, including
            // when opening or reading ultimately returns an error.
            let opened = source(file, &destination);
            if self.stopped()? {
                return Ok(false);
            }
            let opened = opened?;
            // Android providers may return a pipe or report no size.
            sizes.push(
                opened
                    .as_ref()
                    .and_then(|input| input.metadata().ok())
                    .filter(|m| m.is_file() && m.len() > 0)
                    .map(|m| m.len()),
            );
            if let Some(mut input) = opened {
                loop {
                    if self.stopped()? {
                        return Ok(false);
                    }
                    let chunk = input.read(&mut buffer);
                    if self.stopped()? {
                        return Ok(false);
                    }
                    let read = match chunk {
                        Ok(0) => break,
                        Ok(n) => n,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e.into()),
                    };
                    output.write_all(&buffer[..read])?;
                    self.bytes += read as u64;
                    if self.bytes == read as u64 {
                        self.report(false);
                    }
                }
            }
            self.files += 1;
        }
        // Recheck the complete batch before indexing. A provider may have
        // returned EOF early, or an earlier copy may no longer exist.
        for (name, size) in staged.created.iter().zip(sizes) {
            if self.stopped()? {
                return Ok(false);
            }
            let media = matches!(classify(name), Some("audio" | "video"));
            let info = fs::symlink_metadata(staged.work.join(name))?;
            if !info.is_file()
                || (media && info.len() == 0)
                || size.is_some_and(|n| n != info.len())
            {
                return Err("文件复制不完整，请检查所选文件后重试。".into());
            }
            staged.expected.insert(name.clone(), info.len());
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
        let name = name_of(&file);
        if progress.stopped()? {
            return Ok(None);
        }
        let name = name?;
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
    if !fs::symlink_metadata(&storage)?.is_dir() {
        return Err("无法核对本机导入目录。".into());
    }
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
        expected: HashMap::with_capacity(files.len()),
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
    let Some(mut staged) = staged else {
        return Ok(stopped());
    };
    let expected = std::mem::take(&mut staged.expected);
    let result = match staged.work.to_str() {
        Some(path) => scan::run(job.clone(), path, "local", 0, true, Some(expected)).await,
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

#[cfg(test)]
mod tests {
    use super::*;

    async fn import_track(core: &Arc<Core>, path: &Path) -> Result<Value, String> {
        import_files(
            core,
            vec![path.to_owned()],
            |_| Ok("track.mp3".into()),
            |path, _| File::open(path).map(Some).map_err(|e| e.to_string()),
        )
        .await
    }

    #[tokio::test]
    async fn early_eof_rolls_back_and_reselecting_creates_independent_copies() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        let input = temp.path().join("provider");
        fs::write(&input, vec![7; 800_000]).unwrap();
        let interrupted = input.clone();
        core.events(move |channel, data| {
            if channel == "library:scanProgress"
                && data["phase"] == "copying"
                && data["batch"] == 1
                && data["copiedBytes"] != 0
            {
                // Simulate a provider ending the file while it is being read.
                File::create(&interrupted).unwrap();
            }
        });
        assert!(import_track(&core, &input).await.is_err());
        assert_eq!(
            fs::read_dir(core.data_dir.join("imports")).unwrap().count(),
            0
        );
        assert!(core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());
        fs::write(&input, b"first").unwrap();
        let first = import_track(&core, &input).await.unwrap();
        fs::write(&input, b"retry").unwrap();
        let second = import_track(&core, &input).await.unwrap();
        assert_ne!(first["works"][0]["id"], second["works"][0]["id"]);
        let read = |work: &Value| {
            fs::read(Path::new(work["rootPath"].as_str().unwrap()).join("track.mp3")).unwrap()
        };
        assert_eq!(read(&first), b"first");
        assert_eq!(read(&second), b"retry");
    }

    #[tokio::test]
    async fn a_batch_changed_after_indexing_starts_never_commits_a_partial_work() {
        for (lost, truncate) in [
            ("track.mp3", false),
            ("cover.jpg", false),
            ("track.mp3", true),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let core = Core::open(temp.path().join("data")).unwrap();
            core.events(move |channel, data| {
                if channel == "library:scanProgress" && data["phase"] == "started" {
                    let path = Path::new(data["rootPath"].as_str().unwrap()).join(lost);
                    if truncate {
                        fs::write(path, b"a").unwrap();
                    } else {
                        fs::remove_file(path).unwrap();
                    }
                }
            });
            let result = import_files(
                &core,
                vec!["track.mp3", "cover.jpg"],
                |name| Ok((*name).into()),
                |_, destination| {
                    fs::write(destination, b"data").unwrap();
                    Ok(None)
                },
            )
            .await;
            assert!(result.is_err());
            let roots = core
                .dispatch("library:listRoots", json!({"checkReachability":false}))
                .await
                .unwrap();
            assert_eq!(roots, json!([]));
            assert_eq!(
                fs::read_dir(core.data_dir.join("imports")).unwrap().count(),
                0
            );
        }
    }

    #[tokio::test]
    async fn stopped_provider_calls_roll_back_even_when_they_return_an_error() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        for during_name in [false, true] {
            let naming = core.clone();
            let opening = core.clone();
            let result = import_files(
                &core,
                vec![()],
                move |_| {
                    if during_name {
                        naming.scan.control("library:scanStop", None).unwrap();
                        return Err("模拟文件名读取失败".into());
                    }
                    Ok("track.mp3".into())
                },
                move |_, _| {
                    opening.scan.control("library:scanStop", None).unwrap();
                    Err("模拟云端文件已断开".into())
                },
            )
            .await
            .unwrap();
            assert_eq!(result["stopped"], true);
            assert_eq!(
                fs::read_dir(core.data_dir.join("imports")).unwrap().count(),
                0
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn provider_stream_without_a_length_is_still_supported() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        let (reader, mut writer) = std::os::unix::net::UnixStream::pair().unwrap();
        writer.write_all(b"stream").unwrap();
        drop(writer);
        let result = import_files(
            &core,
            vec![reader],
            |_| Ok("track.mp3".into()),
            |stream, _| Ok(Some(std::os::fd::OwnedFd::from(stream).into())),
        )
        .await
        .unwrap();
        let copy = Path::new(result["rootPath"].as_str().unwrap()).join("track.mp3");
        assert_eq!(fs::read(copy).unwrap(), b"stream");
    }

    #[tokio::test]
    async fn empty_or_lost_media_does_not_create_an_artwork_only_import() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        for lost in [true, false] {
            let result = import_files(
                &core,
                vec!["track.mp3", "cover.jpg"],
                |name| Ok((*name).into()),
                move |name, destination| {
                    if lost || name == "cover.jpg" {
                        fs::write(destination, b"data").unwrap();
                    }
                    if lost && name == "cover.jpg" {
                        fs::remove_file(destination.with_file_name("track.mp3")).unwrap();
                    }
                    Ok(None)
                },
            )
            .await;
            assert!(result.is_err());
            assert_eq!(
                fs::read_dir(core.data_dir.join("imports")).unwrap().count(),
                0
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linked_storage_does_not_receive_private_copies() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        let external = temp.path().join("external");
        fs::create_dir(&external).unwrap();
        std::os::unix::fs::symlink(&external, core.data_dir.join("imports")).unwrap();
        let input = temp.path().join("track.mp3");
        fs::write(&input, b"audio").unwrap();
        let result = import_track(&core, &input).await;
        assert_eq!(fs::read_dir(&external).unwrap().count(), 0);
        assert!(result.is_err());
    }
}

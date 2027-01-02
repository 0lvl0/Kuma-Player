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
    directories: Vec<PathBuf>,
    expected: HashMap<PathBuf, u64>,
    previous: Value,
}

impl Staged {
    fn discard(&self, core: &Core) -> Result<(), String> {
        discard_failed_import(
            core,
            &self.work,
            &self.created,
            &self.directories,
            &self.previous,
        )
    }
}

struct Progress<'a> {
    job: &'a scan::Running,
    total: usize,
    files: usize,
    bytes: u64,
    reported: Option<Instant>,
}

impl<'a> Progress<'a> {
    fn new(job: &'a scan::Running) -> Self {
        Self {
            job,
            total: 0,
            files: 0,
            bytes: 0,
            reported: None,
        }
    }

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
        files: Vec<(PathBuf, T, Option<u64>)>,
        source: impl Fn(T, &Path) -> Result<Option<File>, String>,
    ) -> Fallible<bool> {
        let mut buffer = vec![0; 256 * 1024];
        let mut sizes = Vec::with_capacity(files.len());
        self.total = files.len();
        self.report(false);
        let mut parents = HashSet::new();
        for (name, file, length) in files {
            if self.stopped()? {
                return Ok(false);
            }
            // Create only parents of supported files. Never merge distinct
            // directories on case-insensitive or normalizing filesystems.
            let mut parent = PathBuf::new();
            for component in name.parent().unwrap().components() {
                parent.push(component);
                if parents.insert(parent.clone()) {
                    fs::create_dir(staged.work.join(&parent)).map_err(|e| match e.kind() {
                        io::ErrorKind::AlreadyExists => DUPLICATE.to_owned(),
                        _ => e.to_string(),
                    })?;
                    staged.directories.push(parent.clone());
                }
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
            sizes.push(length.or_else(|| {
                opened
                    .as_ref()
                    .and_then(|input| input.metadata().ok())
                    .filter(|m| m.is_file() && m.len() > 0)
                    .map(|m| m.len())
            }));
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

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty()
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
        && Path::new(name).file_name() == Some(name.as_ref())
}

fn stage_files<T>(
    job: &scan::Running,
    selected: Vec<T>,
    title: Option<String>,
    name_of: impl Fn(&T) -> Result<PathBuf, String>,
    source: impl Fn(T, &Path) -> Result<Option<File>, String>,
) -> Fallible<Option<Staged>> {
    let mut progress = Progress::new(job);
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
        if !name.to_str().is_some_and(valid_name) {
            return Err("文件名无效。".into());
        }
        if classify(&name).is_some() {
            if !names.insert(name.clone()) {
                return Err(DUPLICATE.into());
            }
            files.push((name, file, None));
        }
    }
    let title = title
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    stage(&mut progress, files, title, source)
}

/// A native provider returns a single display name, directory flag, handle
/// and optional byte count. Only the core builds relative destination paths.
pub type FolderEntry<T> = (String, bool, T, Option<u64>);

pub struct PreparedImport {
    job: Arc<scan::Running>,
    staged: Option<Staged>,
}

/// Run synchronously within the provider's temporary read grant. Indexing
/// only needs the private copy and can run after the grant has been released.
pub fn prepare_folder<T>(
    core: &Arc<Core>,
    title: &str,
    root: T,
    children: impl Fn(&T) -> Result<Vec<FolderEntry<T>>, String>,
    open: impl Fn(&T) -> Result<File, String>,
) -> Result<PreparedImport, String> {
    use crate::services::comic_import::{ignored, MAX_DEPTH, MAX_FILES};
    let (job, _) = scan::Running::begin(core, None).map_err(|e| e.to_string())?;
    let collect = || -> Fallible<Option<Staged>> {
        let mut progress = Progress::new(&job);
        let mut stack = vec![(PathBuf::new(), root, 0)];
        let mut remaining = MAX_FILES;
        let mut files = Vec::new();
        while let Some((base, dir, depth)) = stack.pop() {
            if progress.stopped()? {
                return Ok(None);
            }
            let entries = children(&dir);
            if progress.stopped()? {
                return Ok(None);
            }
            let entries = entries?;
            remaining = remaining
                .checked_sub(entries.len())
                .ok_or("目录内容过多，请选择单部作品文件夹。")?;
            let mut names = HashSet::new();
            for (name, directory, handle, size) in entries {
                if !valid_name(&name) {
                    return Err("文件夹中有无效的文件名。".into());
                }
                if ignored(&name) {
                    continue;
                }
                let path = base.join(&name);
                if !directory && classify(&path).is_none() {
                    continue;
                }
                if !names.insert(name) {
                    return Err(DUPLICATE.into());
                }
                if directory {
                    if depth >= MAX_DEPTH {
                        return Err("目录层级过深，请选择单部作品文件夹。".into());
                    }
                    stack.push((path, handle, depth + 1));
                } else {
                    files.push((path, handle, size));
                }
            }
        }
        stage(&mut progress, files, Some(title), |handle, _| {
            open(&handle).map(Some)
        })
    };
    let staged = collect().map_err(|e| e.to_string())?;
    Ok(PreparedImport { job, staged })
}

fn stage<T>(
    progress: &mut Progress<'_>,
    files: Vec<(PathBuf, T, Option<u64>)>,
    title: Option<&str>,
    source: impl Fn(T, &Path) -> Result<Option<File>, String>,
) -> Fallible<Option<Staged>> {
    let first = files
        .iter()
        .find(|(name, _, _)| matches!(classify(name), Some("audio" | "video")))
        .ok_or("未找到支持的音频或视频，请重新选择。")?;
    let title = title
        .or_else(|| first.0.file_stem()?.to_str())
        .filter(|name| valid_name(name) && name.len() <= 255)
        .ok_or("作品名无效或过长，请换一个较短的名称。")?;
    let job = progress.job;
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
        directories: Vec::new(),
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
    title: Option<String>,
    name_of: impl Fn(&T) -> Result<PathBuf, String> + Send + 'static,
    source: impl Fn(T, &Path) -> Result<Option<File>, String> + Send + 'static,
) -> Result<Value, String> {
    let (job, _) = scan::Running::begin(core, None).map_err(|e| e.to_string())?;
    let copy = job.clone();
    let staged =
        tokio::task::spawn_blocking(move || stage_files(&copy, selected, title, name_of, source))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    PreparedImport { job, staged }.finish().await
}

impl Drop for PreparedImport {
    fn drop(&mut self) {
        // A cancelled picker request may lose its receiver during a long copy.
        if let Some(staged) = &self.staged {
            let _ = staged.discard(&self.job.core);
        }
    }
}

impl PreparedImport {
    pub async fn finish(mut self) -> Result<Value, String> {
        let job = self.job.clone();
        let staged = self.staged.take();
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
}

#[cfg(test)]
mod tests {
    use super::*;

    fn children(dir: &Path) -> Result<Vec<FolderEntry<PathBuf>>, String> {
        Ok(fs::read_dir(dir)
            .unwrap()
            .map(|entry| {
                let file = entry.unwrap();
                let stat = file.metadata().unwrap();
                (
                    file.file_name().into_string().unwrap(),
                    stat.is_dir(),
                    file.path(),
                    Some(stat.len()),
                )
            })
            .collect())
    }

    fn read_file(path: &Path) -> Result<File, String> {
        File::open(path).map_err(|e| e.to_string())
    }

    #[tokio::test]
    async fn one_folder_preserves_subdirectories_titles_and_the_copy_lifecycle() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        let root = temp.path().join("雨中的森林");
        for name in [
            "CD1/Track01.mp3",
            "CD2/WAV/Track01.mp3",
            "CD1/Track01.srt",
            "cover.jpg",
            "@eaDir/skip.wav",
            ".hidden.wav",
            "notes/private.json",
        ] {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, name).unwrap();
        }
        let copy = prepare_folder(
            &core,
            "雨中的森林",
            root.clone(),
            |dir| children(dir),
            |file| read_file(file),
        )
        .unwrap();
        let saved = temp.path().join("original");
        fs::rename(&root, &saved).unwrap();
        let scan = copy.finish().await.unwrap();
        assert_eq!(scan["works"].as_array().unwrap().len(), 1);
        let work = &scan["works"][0];
        assert_eq!(work["title"], "雨中的森林");
        assert_eq!(work["audioCount"], 2);
        assert_eq!(work["imageCount"], 1);
        let path = Path::new(scan["rootPath"].as_str().unwrap());
        for name in [
            "CD1/Track01.mp3",
            "CD2/WAV/Track01.mp3",
            "CD1/Track01.srt",
            "cover.jpg",
        ] {
            assert_eq!(fs::read_to_string(path.join(name)).unwrap(), name);
        }
        for name in ["@eaDir", ".hidden.wav", "notes"] {
            assert!(!path.join(name).exists());
        }
        let manage = |op| core.dispatch("library:manageImport", json!({"op":op,"rootId":1}));
        manage("hide").await.unwrap();
        manage("restore").await.unwrap();
        let rescanned = core
            .dispatch(
                "library:scan",
                json!({"rootPath":path,"workDirectoryDepth":0}),
            )
            .await
            .unwrap();
        assert_eq!(rescanned["works"][0]["id"], work["id"]);
        manage("hide").await.unwrap();
        let extra = path.join("CD2/WAV/unrelated.txt");
        fs::write(&extra, "keep").unwrap();
        assert!(manage("delete").await.is_err());
        assert!(path.join("CD1/Track01.mp3").exists());
        fs::remove_file(extra).unwrap();
        #[cfg(unix)]
        {
            fs::rename(path.join("CD1"), path.join("saved")).unwrap();
            std::os::unix::fs::symlink(saved.join("CD1"), path.join("CD1")).unwrap();
            assert!(manage("delete").await.is_err());
            fs::remove_file(path.join("CD1")).unwrap();
            fs::rename(path.join("saved"), path.join("CD1")).unwrap();
        }
        manage("delete").await.unwrap();
        assert!(!path.parent().unwrap().exists());
        assert_eq!(
            fs::read_to_string(saved.join("CD1/Track01.mp3")).unwrap(),
            "CD1/Track01.mp3"
        );
    }

    #[tokio::test]
    async fn nested_import_incomplete_cancelled_or_abandoned_leaves_no_copy() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        let root = temp.path().join("provider");
        fs::create_dir_all(root.join("CD1/wav")).unwrap();
        let input = root.join("CD1/wav/file.wav");
        fs::write(&input, b"song").unwrap();
        let bad = prepare_folder(
            &core,
            "album",
            root.clone(),
            |dir| {
                let mut entries = children(dir)?;
                for row in &mut entries {
                    if !row.1 {
                        row.3 = Some(5000);
                    }
                }
                Ok(entries)
            },
            |file| read_file(file),
        );
        assert!(bad.is_err());
        let interrupted = prepare_folder(
            &core,
            "album",
            root.clone(),
            |dir| children(dir),
            |path| {
                core.scan.control("library:scanStop", None).unwrap();
                read_file(path)
            },
        )
        .unwrap()
        .finish()
        .await
        .unwrap();
        assert_eq!(interrupted["stopped"], true);
        drop(
            prepare_folder(
                &core,
                "album",
                root.clone(),
                |dir| children(dir),
                |file| read_file(file),
            )
            .unwrap(),
        );
        assert_eq!(
            fs::read_dir(core.data_dir.join("imports")).unwrap().count(),
            0
        );
        assert_eq!(fs::read(input).unwrap(), b"song");
        for entry in ["../file.wav", "/file.wav", "x\\file.wav", "cover.jpg"] {
            assert!(prepare_folder(
                &core,
                "album",
                (),
                |_| Ok(vec![(entry.to_owned(), false, (), None)]),
                |_| panic!("invalid selection")
            )
            .is_err());
        }
    }

    #[tokio::test]
    async fn multiple_files_use_optional_work_title_or_first_playable_stem() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path().join("data")).unwrap();
        let source = temp.path().join("Track01.mp3");
        fs::write(&source, b"song").unwrap();
        for (title, expected) in [
            ("  夏夜  ", Some("夏夜")),
            (" ", Some("Track01")),
            ("../bad", None),
            (".", None),
            ("..", None),
            ("x/y", None),
            ("x\\y", None),
        ] {
            let path = source.clone();
            let result = import_files(
                &core,
                vec!["cover.png", "Track01.mp3", "Track02.mp3"],
                Some(title.into()),
                |name| Ok((*name).into()),
                move |_, _| read_file(&path).map(Some),
            )
            .await;
            if let Some(expected) = expected {
                let result = result.unwrap();
                assert_eq!(result["works"][0]["title"], expected);
                assert!(Path::new(result["rootPath"].as_str().unwrap())
                    .join("Track01.mp3")
                    .exists());
            } else {
                assert!(result.is_err());
            }
        }
    }

    async fn import_track(core: &Arc<Core>, path: &Path) -> Result<Value, String> {
        import_files(
            core,
            vec![path.to_owned()],
            None,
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
                None,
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
                None,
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
            None,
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
                None,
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

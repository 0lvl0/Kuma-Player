//! A mobile document picker grants temporary access. Preserve the selected
//! hierarchy in a new private batch, scoped to the lifetime of this import.
use kuma_core::services::comic_import::{
    classify, ignored, sidecar, MAX_DEPTH, MAX_FILES, MAX_METADATA,
};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

const INVALID: &str = "无法读取所选文件夹，请检查权限和文件名后重试。";
const TOO_LARGE: &str = "所选目录层级或文件过多，请选择更小的文件夹。";
const INCOMPLETE: &str = "导入的文件不完整，请检查文件是否可用和本机剩余空间。";

#[cfg(mobile)]
pub(super) async fn add(
    window: &tauri::WebviewWindow,
    core: std::sync::Arc<kuma_core::Core>,
) -> Result<serde_json::Value, String> {
    use tauri::Manager;
    // Never overlap pickers (including Android while returning from SAF).
    let _guard = super::mobile::PICKER
        .try_lock()
        .map_err(|_| "请等待上一次导入完成。")?;
    #[cfg(not(feature = "smoke"))]
    let data = window.path().app_data_dir().map_err(super::message)?;
    #[cfg(feature = "smoke")]
    let data = window.state::<tempfile::TempDir>().path().join("profile");

    #[cfg(target_os = "ios")]
    let imported = {
        let store = storage(&data)?;
        super::ios::pick_folder(window, Some(&store), {
            let store = store.clone();
            move |path| stage_folder(&store, path)
        })
        .await?
    };
    #[cfg(target_os = "android")]
    let imported = tokio::task::spawn_blocking(move || {
        let Some(folder) = crate::android::pick_comic_folder()? else {
            return Ok::<_, String>(None);
        };
        let name = crate::android::display_name(&folder)?
            .into_string()
            .map_err(|_| INVALID)?;
        stage(&storage(&data)?, &name, &folder).map(Some)
    })
    .await
    .map_err(super::message)??;

    let Some(copy) = imported else {
        return Ok(serde_json::json!({"cancelled":true}));
    };
    // Keep the copy alive through the database commit even on a WebView reload.
    tokio::spawn(copy.index(core))
        .await
        .map_err(super::message)?
}

// Audio and comic imports use the same provider grants and read-only
// document handles, but have separate file filters, storage and indexing.
#[cfg(mobile)]
pub(super) async fn pick_audio_folder(
    _window: &tauri::WebviewWindow,
    core: std::sync::Arc<kuma_core::Core>,
) -> Result<Option<kuma_core::library::PreparedImport>, String> {
    #[cfg(target_os = "ios")]
    return super::ios::pick_folder(_window, None, move |source| {
        let storage = kuma_core::library::canonical(&core.data_dir).map_err(|_| INVALID)?;
        let source = checked_source(&storage, source)?;
        let title = source
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or(INVALID)?
            .to_owned();
        prepare_audio(&core, &title, source)
    })
    .await;
    #[cfg(target_os = "android")]
    tokio::task::spawn_blocking(move || {
        let Some(folder) = crate::android::pick_comic_folder()? else {
            return Ok(None);
        };
        let title = crate::android::display_name(&folder)?
            .into_string()
            .map_err(|_| INVALID)?;
        prepare_audio(&core, &title, folder).map(Some)
    })
    .await
    .map_err(super::message)?
}

#[cfg(mobile)]
fn prepare_audio<T: Document>(
    core: &std::sync::Arc<kuma_core::Core>,
    title: &str,
    root: T,
) -> Result<kuma_core::library::PreparedImport, String> {
    kuma_core::library::prepare_folder(
        core,
        title,
        root,
        |dir| {
            Ok(dir
                .children()?
                .into_iter()
                .map(|e| (e.name, e.directory, e.source, e.size))
                .collect())
        },
        Document::open,
    )
}

fn storage(data: &Path) -> Result<PathBuf, String> {
    let dir = kuma_core::library::canonical(data)
        .map_err(|_| INVALID)?
        .join("comic-imports");
    if let Err(e) = fs::create_dir(&dir) {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(INCOMPLETE.into());
        }
    }
    if !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())
        || !kuma_core::library::is_bound_path(&dir)
    {
        return Err(INVALID.into());
    }
    Ok(dir)
}

pub(super) struct Pending {
    path: PathBuf,
    keep: bool,
}

impl Pending {
    async fn index(
        mut self,
        core: std::sync::Arc<kuma_core::Core>,
    ) -> Result<serde_json::Value, String> {
        let result = kuma_core::services::add_local_comic_folder(&core, self.path.clone()).await?;
        self.keep = true;
        drop(self);
        Ok(result)
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        // Only the random batch created via create_dir below belongs to us.
        // Never remove the picker source or follow a replacement link.
        if !self.keep {
            if let Some(batch) = self
                .path
                .parent()
                .filter(|p| kuma_core::library::is_bound_path(p))
            {
                let _ = fs::remove_dir_all(batch);
            }
        }
    }
}

struct Entry<T> {
    name: String,
    directory: bool,
    source: T,
    size: Option<u64>,
}

trait Document: Sized {
    fn children(&self) -> Result<Vec<Entry<Self>>, String>;
    fn open(&self) -> Result<File, String>;
}

#[cfg(target_os = "android")]
impl Document for tauri_plugin_dialog::FilePath {
    fn children(&self) -> Result<Vec<Entry<Self>>, String> {
        Ok(crate::android::comic_children(self)?
            .into_iter()
            .map(|(name, directory, source, size)| Entry {
                name,
                directory,
                source,
                size,
            })
            .collect())
    }

    fn open(&self) -> Result<File, String> {
        crate::android::open(self)
    }
}

#[cfg(any(target_os = "ios", test))]
fn checked_source(storage: &Path, source: &Path) -> Result<PathBuf, String> {
    if !fs::symlink_metadata(source).is_ok_and(|m| m.is_dir()) {
        return Err(INVALID.into());
    }
    let source = kuma_core::library::canonical(source).map_err(|_| INVALID)?;
    if source.starts_with(storage) || storage.starts_with(&source) {
        return Err(INVALID.into());
    }
    Ok(source)
}

#[cfg(any(target_os = "ios", test))]
pub(super) fn stage_folder(storage: &Path, source: &Path) -> Result<Pending, String> {
    let source = checked_source(storage, source)?;
    let name = source.file_name().and_then(|n| n.to_str()).ok_or(INVALID)?;
    stage(storage, name, &source)
}

#[cfg(any(target_os = "ios", test))]
impl Document for PathBuf {
    fn children(&self) -> Result<Vec<Entry<Self>>, String> {
        if !kuma_core::library::is_bound_path(self) {
            return Err(INVALID.into());
        }
        let mut entries = Vec::new();
        for item in fs::read_dir(self).map_err(|_| INVALID)? {
            let item = item.map_err(|_| INVALID)?;
            let kind = item.file_type().map_err(|_| INVALID)?;
            if !kind.is_file() && !kind.is_dir() {
                continue;
            }
            if entries.len() >= MAX_FILES {
                return Err(TOO_LARGE.into());
            }
            entries.push(Entry {
                name: item.file_name().into_string().map_err(|_| INVALID)?,
                directory: kind.is_dir(),
                source: item.path(),
                size: None,
            });
        }
        Ok(entries)
    }

    fn open(&self) -> Result<File, String> {
        if !kuma_core::library::is_bound_path(self) {
            return Err(INVALID.into());
        }
        let mut opts = File::options();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = opts.open(self).map_err(|_| INVALID)?;
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return Err(INVALID.into());
        }
        Ok(file)
    }
}

fn validate(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || Path::new(name).file_name() != Some(name.as_ref())
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn stage(storage: &Path, name: &str, source: &impl Document) -> Result<Pending, String> {
    validate(name)?;
    if !kuma_core::library::is_bound_path(storage) {
        return Err(INVALID.into());
    }
    let batch = storage.join(format!("{:032x}", rand::random::<u128>()));
    fs::create_dir(&batch).map_err(|_| INCOMPLETE)?;
    let copy = Pending {
        path: batch.join(name),
        keep: false,
    };
    let mut remaining = MAX_FILES;
    copy_tree(source, &copy.path, 0, &mut remaining)?;
    Ok(copy)
}

fn copy_tree(
    source: &impl Document,
    target: &Path,
    depth: usize,
    remaining: &mut usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(TOO_LARGE.into());
    }
    fs::create_dir(target).map_err(|_| INCOMPLETE)?;
    let entries = source.children()?;
    *remaining = remaining.checked_sub(entries.len()).ok_or(TOO_LARGE)?;
    let videos: HashSet<_> = entries
        .iter()
        .filter(|e| {
            !e.directory && !ignored(&e.name) && classify(Path::new(&e.name)) == Some("video")
        })
        .filter_map(|e| e.name.rsplit_once('.').map(|(stem, _)| stem.to_lowercase()))
        .collect();
    for entry in entries {
        if ignored(&entry.name) {
            continue;
        }
        validate(&entry.name)?;
        let path = target.join(&entry.name);
        if entry.directory {
            copy_tree(&entry.source, &path, depth + 1, remaining)?;
            continue;
        }
        let kind = classify(&path);
        let metadata = sidecar(&entry.name);
        if metadata {
            // Don't copy unrelated JSON files from the selected tree.
            let generic = matches!(
                entry.name.to_ascii_lowercase().as_str(),
                "metadata.json" | "info.json" | "work.json" | "comicinfo.xml"
            );
            let paired = entry
                .name
                .rsplit_once('.')
                .is_some_and(|(stem, _)| videos.contains(&stem.to_lowercase()));
            if !(generic || paired) || entry.size.is_some_and(|n| n > MAX_METADATA) {
                continue;
            }
        } else if kind.is_none() {
            continue;
        }
        let file = entry.source.open()?;
        let expected = entry.size.or_else(|| {
            file.metadata()
                .ok()
                .filter(|m| m.is_file())
                .map(|m| m.len())
        });
        if metadata && expected.is_some_and(|n| n > MAX_METADATA) {
            continue;
        }
        // SAF providers can return a pipe of unknown length. Never trust a
        // metadata extension enough to download the rest of an oversized file.
        let limit = if metadata { MAX_METADATA + 1 } else { u64::MAX };
        let mut output = File::create_new(&path).map_err(|_| INCOMPLETE)?;
        let bytes = io::copy(&mut file.take(limit), &mut output).map_err(|_| INCOMPLETE)?;
        if metadata && bytes > MAX_METADATA {
            drop(output);
            fs::remove_file(&path).map_err(|_| INCOMPLETE)?;
        } else if expected.is_some_and(|n| n != bytes) || (kind == Some("video") && bytes == 0) {
            return Err(INCOMPLETE.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn imported_editions_are_available_after_the_provider_disconnects() {
        use serde_json::json;
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let core = kuma_core::Core::open(data.clone()).unwrap();
        core.set_setting("voiceComic.enabled", &json!(true))
            .unwrap();
        let store = storage(&data).unwrap();
        let folder = temp.path().join("RJ123456 示例");
        fs::create_dir_all(folder.join("汉化版")).unwrap();
        fs::write(folder.join("原版.mp4"), "video").unwrap();
        fs::write(folder.join("汉化版/另一版.mp4"), "other").unwrap();
        fs::write(folder.join("cover.png"), "picture").unwrap();
        fs::write(
            folder.join("info.json"),
            r#"{"title":"示例作品","tags":["夏天"]}"#,
        )
        .unwrap();
        let copy = stage_folder(&store, &folder).unwrap();
        let saved = copy.path.clone();
        fs::rename(folder, temp.path().join("disconnected")).unwrap();
        let status = copy.index(core.clone()).await.unwrap();
        assert_eq!(status["workCount"], 1);
        assert_eq!(status["roots"][0]["name"], "RJ123456 示例");
        let works = core
            .dispatch("voiceComic:localList", json!(null))
            .await
            .unwrap();
        assert_eq!(works[0]["title"], "示例作品");
        assert_eq!(works[0]["externalId"], "RJ123456");
        assert_eq!(works[0]["metadataJson"]["tags"], json!(["夏天"]));
        assert_eq!(works[0]["videoCount"], 2);
        assert!(works[0]["coverPath"].is_string());
        assert_eq!(fs::read(saved.join("汉化版/另一版.mp4")).unwrap(), b"other");
    }

    #[test]
    fn copy_preserves_the_work_and_edition_names_and_skips_unrelated_files() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("RJ123456 示例");
        let edition = source.join("翻译版");
        fs::create_dir_all(&edition).unwrap();
        fs::write(edition.join("视频.MP4"), "video").unwrap();
        fs::write(edition.join("视频.JSON"), "{}").unwrap();
        fs::write(edition.join("视频.zh.srt"), "subtitle").unwrap();
        fs::write(source.join("原版.webm"), "second").unwrap();
        fs::write(source.join("cover.jpg"), "cover").unwrap();
        fs::write(source.join("metadata.json"), "{}").unwrap();
        fs::write(source.join("ComicInfo.xml"), "<ComicInfo/>").unwrap();
        fs::write(source.join("notes.txt"), "skip").unwrap();
        fs::write(source.join("personal.json"), "{}").unwrap();
        fs::write(source.join("work.json"), vec![0; MAX_METADATA as usize + 1]).unwrap();
        fs::create_dir(source.join("@eaDir")).unwrap();
        fs::write(source.join("@eaDir/skip.mp4"), "skip").unwrap();

        let store = storage(temp.path()).unwrap();
        let mut copy = stage_folder(&store, &source).unwrap();
        assert_eq!(copy.path.file_name(), source.file_name());
        let batch = copy.path.parent().unwrap();
        assert_eq!(batch.parent(), Some(store.as_path()));
        assert_eq!(batch.file_name().unwrap().len(), 32);
        for file in [
            "翻译版/视频.MP4",
            "翻译版/视频.JSON",
            "翻译版/视频.zh.srt",
            "原版.webm",
            "cover.jpg",
            "metadata.json",
            "ComicInfo.xml",
        ] {
            assert_eq!(
                fs::read(copy.path.join(file)).unwrap(),
                fs::read(source.join(file)).unwrap()
            );
        }
        for skipped in ["notes.txt", "work.json", "personal.json", "@eaDir"] {
            assert!(!copy.path.join(skipped).exists());
        }
        let saved = copy.path.clone();
        copy.keep = true;
        drop(copy);
        assert!(saved.is_dir());
        // A failed duplicate scan may discard only its own fresh batch.
        let duplicate = stage_folder(&store, &source).unwrap();
        let failed = duplicate.path.parent().unwrap().to_owned();
        drop(duplicate);
        assert!(!failed.exists());
        assert!(saved.is_dir());
        assert!(source.is_dir());
    }

    #[test]
    fn invalid_or_partial_copy_never_leaves_a_batch() {
        let temp = tempfile::tempdir().unwrap();
        let store = storage(temp.path()).unwrap();
        let source = temp.path().join("Folder");
        fs::create_dir(&source).unwrap();
        for invalid in [
            "",
            ".",
            "..",
            "/absolute",
            "a/b",
            "a\\b",
            "line\nbreak",
            "a\0b",
        ] {
            assert!(stage(&store, invalid, &source).is_err());
        }
        assert!(stage_folder(&store, temp.path()).is_err());
        assert!(stage_folder(&store, &store).is_err());
        fs::write(source.join("clip.mp4"), []).unwrap();
        assert!(stage_folder(&store, &source).is_err());
        assert_eq!(fs::read_dir(&store).unwrap().count(), 0);
        assert!(source.join("clip.mp4").exists());
    }

    #[test]
    fn interrupted_document_provider_rolls_back_the_whole_tree() {
        struct Provider(PathBuf);
        impl Document for Provider {
            fn children(&self) -> Result<Vec<Entry<Self>>, String> {
                Ok(["first.mp4", "partial.mp4"]
                    .into_iter()
                    .map(|name| Entry {
                        name: name.to_owned(),
                        directory: false,
                        source: Provider(self.0.join(name)),
                        size: Some(4),
                    })
                    .collect())
            }

            fn open(&self) -> Result<File, String> {
                File::open(&self.0).map_err(|_| INVALID.into())
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let store = storage(temp.path()).unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("first.mp4"), b"1234").unwrap();
        fs::write(source.join("partial.mp4"), b"12").unwrap();
        assert!(stage(&store, "RJ123456", &Provider(source.clone())).is_err());
        assert_eq!(fs::read_dir(store).unwrap().count(), 0);
        assert_eq!(fs::read(source.join("first.mp4")).unwrap(), b"1234");
        assert_eq!(fs::read(source.join("partial.mp4")).unwrap(), b"12");
    }

    #[cfg(unix)]
    #[test]
    fn provider_and_import_directory_symlinks_are_not_followed() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let provider = temp.path().join("provider");
        let source = temp.path().join("selected");
        fs::create_dir(&provider).unwrap();
        fs::create_dir(&source).unwrap();
        fs::write(provider.join("outside.mp4"), "outside").unwrap();
        symlink(&provider, temp.path().join("comic-imports")).unwrap();
        assert!(storage(temp.path()).is_err());
        fs::remove_file(temp.path().join("comic-imports")).unwrap();
        let store = storage(temp.path()).unwrap();
        symlink(&provider, source.join("linked")).unwrap();
        symlink(provider.join("outside.mp4"), source.join("movie.mp4")).unwrap();
        assert!(stage_folder(&store, &source.join("linked")).is_err());
        let copy = stage_folder(&store, &source).unwrap();
        assert_eq!(fs::read_dir(&copy.path).unwrap().count(), 0);
        drop(copy);
        assert_eq!(
            fs::read_to_string(provider.join("outside.mp4")).unwrap(),
            "outside"
        );
    }
}

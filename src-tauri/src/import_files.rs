use std::{fs::File, path::Path};

pub(super) fn picker_source(
    source: &Path,
    target: &Path,
    home: Option<&Path>,
) -> Result<Option<File>, String> {
    use std::fs;
    let meta = fs::symlink_metadata(source).map_err(super::message)?;
    if !meta.is_file() {
        return Err("请选择普通媒体文件。".into());
    }
    let local_copy = home
        .and_then(|path| path.canonicalize().ok())
        .is_some_and(|home| {
            let Ok(path) = source.canonicalize() else {
                return false;
            };
            path.starts_with(home.join("tmp")) || path.starts_with(home.join("Documents/Inbox"))
        });
    // UIDocumentPicker runs in asCopy mode. Only move a verified, private
    // import copy onto the empty file we just reserved. Never move a provider
    // path or an original selected from the app's own Documents folder.
    if local_copy && fs::rename(source, target).is_ok() {
        return Ok(None);
    }
    File::open(source).map(Some).map_err(super::message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn an_inbox_alias_never_moves_a_provider_original() {
        use std::{fs, os::unix::fs::symlink};
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("app");
        let provider = temp.path().join("provider");
        fs::create_dir_all(home.join("Documents")).unwrap();
        fs::create_dir(&provider).unwrap();
        symlink(&provider, home.join("Documents/Inbox")).unwrap();
        let original = provider.join("track.wav");
        fs::write(&original, b"original").unwrap();
        let selected = home.join("Documents/Inbox/track.wav");
        let target = home.join("track.wav");
        let mut output = File::create_new(&target).unwrap();
        let mut input = picker_source(&selected, &target, Some(&home))
            .unwrap()
            .unwrap();
        std::io::copy(&mut input, &mut output).unwrap();
        assert_eq!(fs::read(&original).unwrap(), b"original");
        assert_eq!(fs::read(&target).unwrap(), b"original");
        let link = home.join("link.wav");
        symlink(&original, &link).unwrap();
        assert!(picker_source(&link, &target, Some(&home)).is_err());
    }

    #[test]
    fn only_disposable_picker_copies_move() {
        let temp =
            std::env::temp_dir().join(format!("kuma-import-{:032x}", rand::random::<u128>()));
        let documents = temp.join("Documents");
        let copied = documents.join("Inbox");
        std::fs::create_dir_all(&copied).unwrap();
        let file = copied.join("a.wav");
        let target = temp.join("a.wav");
        std::fs::write(&file, b"first").unwrap();
        let mut reserved = File::create_new(&target).unwrap();
        if let Some(mut source) = picker_source(&file, &target, Some(&temp)).unwrap() {
            std::io::copy(&mut source, &mut reserved).unwrap();
        }
        drop(reserved);
        // The iOS path uses Unix rename semantics. Windows may fall back to
        // copying when the target reservation is still open.
        #[cfg(unix)]
        assert!(!file.exists());
        let original = documents.join("a.wav");
        std::fs::write(&original, b"second").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"first");
        let other = temp.join("b.wav");
        File::create_new(&other).unwrap();
        assert!(picker_source(&original, &other, Some(&temp))
            .unwrap()
            .is_some());
        assert_eq!(std::fs::read(original).unwrap(), b"second");
        std::fs::remove_dir_all(temp).unwrap();
    }
}

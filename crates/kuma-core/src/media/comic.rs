//! Local comic handles refer to catalog rows, never to caller-supplied paths.
//! The sign bit is free on positive SQLite rowids and distinguishes cached
//! artwork from files in a user-selected folder.
use super::{digest, stream, Core, Gateway, Source};
use crate::library;
use std::{io::Read, path::PathBuf, sync::Arc, time::UNIX_EPOCH};

const ARTWORK: u64 = 1 << 63;

#[cfg(test)]
mod tests;

#[derive(Clone)]
pub(super) struct Comic {
    id: u64,
    hash: String,
}

fn file_digest(id: u64, path: &str) -> String {
    digest(&format!("local-comic:{id}"), path)
}

impl Gateway {
    pub(crate) fn comic(&self, file_id: u64, path: &str) -> String {
        // Keep a hex-only ID for the same JPEG preview route as local albums.
        let id = format!("{file_id:016x}{}", file_digest(file_id, path));
        self.local_route(&id, path)
    }

    pub(crate) fn comic_cover(&self, rowid: u64, path: &str) -> String {
        self.comic(ARTWORK | rowid, path)
    }
}

impl Comic {
    pub(super) fn parse(id: &str) -> Option<Self> {
        if id.len() != 80 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        Some(Self {
            id: u64::from_str_radix(&id[..16], 16).ok()?,
            hash: id[16..].to_owned(),
        })
    }

    pub(super) fn resolve(&self, core: &Core) -> Option<PathBuf> {
        if core.setting("voiceComic.enabled") != true {
            return None;
        }
        if self.id & ARTWORK != 0 {
            return self.artwork(core);
        }
        // Drop the DB lock before touching a potentially slow mounted volume.
        let (path, root, kind, size, modified): (String, String, String, u64, u64) = core
            .db
            .lock()
            .ok()?
            .prepare_cached(
                "SELECT f.path,r.path,f.kind,f.size_bytes,f.modified_ms FROM local_comic_files f
                 JOIN local_comic_roots r ON r.id=f.root_id AND r.revision=f.revision
                 WHERE f.id=?",
            )
            .ok()?
            .query_row([self.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .ok()?;
        if file_digest(self.id, &path) != self.hash {
            return None;
        }
        let path = PathBuf::from(path);
        let root = PathBuf::from(root);
        if !root.is_absolute()
            || path == root
            || !path.starts_with(&root)
            || library::classify(&path)? != kind
            || !library::is_bound_path(&path)
        {
            return None;
        }
        let meta = path.metadata().ok()?;
        let stamp = meta
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        (meta.is_file() && meta.len() == size && stamp.as_millis() == u128::from(modified))
            .then_some(path)
    }

    fn artwork(&self, core: &Core) -> Option<PathBuf> {
        // Cached metadata can outlive the last folder containing this work.
        let (path, code): (String, String) = core
            .db
            .lock()
            .ok()?
            .prepare_cached(
                "SELECT e.cover_path,e.code FROM local_comic_enrichment e
                 JOIN local_comic_works w ON w.code=e.code
                 JOIN local_comic_roots r ON r.id=w.root_id WHERE e.id=? LIMIT 1",
            )
            .ok()?
            .query_row([self.id & !ARTWORK], |r| Ok((r.get(0)?, r.get(1)?)))
            .ok()?;
        if file_digest(self.id, &path) != self.hash
            || !(8..=11).contains(&code.len())
            || !matches!(code.get(..2), Some("RJ" | "BJ" | "VJ"))
            || !code[2..].bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let path = PathBuf::from(path);
        let dir = library::canonical(&core.data_dir).ok()?.join("covers");
        (path.parent()? == dir
            && path.file_stem()?.to_str()? == format!("comic-{code}")
            && matches!(path.extension()?.to_str()?, "jpg" | "png")
            && library::is_bound_path(&path)
            && path.is_file())
        .then_some(path)
    }
}

// A local comic subtitle is neither a Kikoeru URL nor an audio library file.
// Keep its path private, and let the shared parser decode the bounded bytes.
pub(crate) async fn subtitle_bytes(
    core: &Arc<Core>,
    url: &str,
    max: usize,
) -> Result<Vec<u8>, String> {
    let Some(Source::Comic(file)) = core.media.lookup(url) else {
        return stream::subtitle_bytes(core, url, max).await;
    };
    core.blocking(move |core| {
        let path = file
            .resolve(core)
            .filter(|path| library::classify(path) == Some("subtitle"))
            .ok_or("此字幕不在当前资料库中。")?;
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .and_then(|f| f.take(max as u64 + 1).read_to_end(&mut bytes))
            .map_err(|_| "读取字幕失败。")?;
        if bytes.len() > max {
            return Err("字幕文件过大。".into());
        }
        Ok(bytes)
    })
    .await
}

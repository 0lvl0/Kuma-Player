//! Local filesystem identity supplements, but never broadens, a picker grant.
//! Do filesystem I/O outside the catalog lock. All rebinding is transactional.
use super::*;
use crate::queue_history::LocalRenames;
use std::{collections::BTreeMap, fs};

#[cfg(windows)]
mod ntfs;

pub(super) const CHANGED: &str = "无法确认这是原来的磁盘、共享或文件夹，已保留原索引。请接回原来源后重试，或将新来源挂载到其他位置再添加。若确定要替换，请先在「来源」中移除旧索引（会丢失手动编辑的资料）。";
pub(super) const WAIT: &str = "暂时无法核对磁盘或共享，已保留原索引。请检查连接和读取权限后重试。";

const WORK_CONFLICT: &str =
    "作品改名后与原有路径冲突，已保留原索引。请将作品移至各自独立的目录后重试。";

pub(super) enum Evidence {
    Offline,
    Unavailable,
    Conflict,
    Verified(String),
}

#[cfg(target_os = "macos")]
fn volume(path: &Path) -> Option<String> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: 0,
        volattr: libc::ATTR_VOL_INFO | libc::ATTR_VOL_UUID,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    let mut data = [0u32; 5];
    // SAFETY: NUL-terminated path, initialized attrlist, and aligned storage
    // for the returned length and one 16-byte volume UUID.
    let result = unsafe {
        libc::getattrlist(
            path.as_ptr(),
            std::ptr::addr_of_mut!(attrs).cast(),
            data.as_mut_ptr().cast(),
            std::mem::size_of_val(&data),
            0,
        )
    };
    (result == 0 && data[0] == 20 && data[1..] != [0; 4]).then(|| format!("uuid:{:x?}", &data[1..]))
}

#[cfg(unix)]
fn node(_path: &Path, info: &fs::Metadata, source: Option<&str>) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    if info.ino() == 0 || (info.is_file() && info.nlink() != 1) {
        return None;
    }
    // ctime changes when a file is renamed. Birth time, when supported, also
    // disambiguates inode reuse. Do not use a file's size or mtime as its id.
    let birth = info
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|t| t.as_nanos())
        .unwrap_or_default();
    let device = source
        .map(str::to_owned)
        .unwrap_or_else(|| format!("dev:{}", info.dev()));
    Some(format!("{device}:{}:{birth}", info.ino()))
}

#[cfg(windows)]
fn windows_source(path: &Path) -> Option<String> {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::{
        NetworkManagement::WNet::WNetGetConnectionW, Storage::FileSystem::GetDriveTypeW,
        System::WindowsProgramming::DRIVE_REMOTE,
    };
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
            let mut drive = [letter as u16, b':' as u16, b'\\' as u16, 0];
            // SAFETY: the drive root is NUL terminated.
            if unsafe { GetDriveTypeW(drive.as_ptr()) } != DRIVE_REMOTE {
                return Some("disk".into());
            }
            // A mapped letter can silently change shares, even between
            // directories backed by the same volume on the same NAS.
            drive[2] = 0;
            let mut share = vec![0u16; 32768];
            let mut len = share.len() as u32;
            // SAFETY: drive now names "X:", len gives capacity in UTF-16 units.
            if unsafe { WNetGetConnectionW(drive.as_ptr(), share.as_mut_ptr(), &mut len) } != 0 {
                return None;
            }
            let end = share.iter().position(|c| *c == 0)?;
            String::from_utf16(&share[..end]).ok()
        }
        Prefix::UNC(host, share) | Prefix::VerbatimUNC(host, share) => {
            Some(format!(r"\\{}\{}", host.to_str()?, share.to_str()?))
        }
        _ => prefix.as_os_str().to_str().map(str::to_owned),
    }
}

#[cfg(windows)]
fn node(path: &Path, info: &fs::Metadata, source: Option<&str>) -> Option<String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    // std::os::windows::fs::MetadataExt cannot supply stable file IDs from
    // directory enumeration. Request only attributes and leave sharing enabled.
    let file = fs::File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let mut fields = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file owns the handle throughout the call and fields is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut fields) } == 0
        || fields.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.is_file() && fields.nNumberOfLinks != 1)
        || (fields.dwVolumeSerialNumber == 0 && source == Some("disk"))
        || (fields.nFileIndexHigh == 0 && fields.nFileIndexLow == 0)
    {
        return None;
    }
    let t = fields.ftCreationTime;
    Some(format!(
        "win:{}:{}:{}:{}:{}:{}",
        source.unwrap_or_default(),
        fields.dwVolumeSerialNumber,
        fields.nFileIndexHigh,
        fields.nFileIndexLow,
        t.dwHighDateTime,
        t.dwLowDateTime
    ))
}

pub(super) fn track(path: &Path, info: &fs::Metadata, kind: &str) -> Option<String> {
    matches!(kind, "audio" | "video")
        .then(|| node(path, info, None))
        .flatten()
}

fn source(_core: &Core, path: &Path, mount: Option<&str>) -> Option<String> {
    let info = fs::symlink_metadata(path).ok().filter(|m| m.is_dir())?;
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    {
        // Private import batch UUIDs survive iOS restoration into a new container.
        let imports = scan::canonical(&_core.data_dir).ok()?.join("imports");
        if imports::batch(path, &imports) {
            return Some(format!(
                "import:{}",
                path.strip_prefix(&imports).ok()?.to_str()?
            ));
        }
    }
    #[cfg(target_os = "macos")]
    let volume = mount.map(str::to_owned).or_else(|| volume(path));
    #[cfg(target_os = "macos")]
    let mount = volume.as_deref();
    #[cfg(windows)]
    let share = windows_source(path)?;
    #[cfg(windows)]
    let mount = mount.or(Some(share.as_str()));
    node(path, &info, mount)
}

// A pre-upgrade database has no volume identifier. Require a surviving
// manifest entry from before the last scan, especially on an empty mount.
// Do not walk the old mount or hold the catalog lock during these checks.
fn legacy_matches(
    core: &Core,
    root: u64,
    old: &Path,
    path: &Path,
    private_batch: bool,
) -> Fallible<bool> {
    let sample = {
        let db = lock(&core.db)?;
        if db
            .prepare_cached("SELECT 1 FROM local_root_identity WHERE root_id=?")?
            .exists([root])?
        {
            return Ok(true);
        }
        let mut q = db.prepare_cached(
            "WITH albums AS (SELECT id FROM works WHERE root_id=?1 LIMIT 16)
             SELECT m.path,m.size_bytes,r.last_scanned_at FROM albums a
             JOIN library_roots r ON r.id=?1 JOIN media_files m ON m.work_id=a.id
             WHERE m.sort_order=(SELECT sort_order FROM media_files WHERE work_id=a.id
                 ORDER BY type IN ('audio','video') DESC, sort_order LIMIT 1)
             UNION ALL SELECT m.path,m.size_bytes,r.last_scanned_at FROM works w
             JOIN library_roots r ON w.root_id=r.id JOIN media_files m ON m.work_id=w.id
             WHERE w.root_id=?1 AND m.type IN ('audio','video') LIMIT 32",
        )?;
        let rows = q.query_map([root], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, u64>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if sample.is_empty() {
        return Ok(true);
    }
    let created = fs::symlink_metadata(path)?.created().ok();
    Ok(sample.iter().any(|(name, size, stamp)| {
        let Some(relative) = Path::new(name).strip_prefix(old).ok() else {
            return false;
        };
        let candidate = path.join(relative);
        let Some(meta) = fs::symlink_metadata(&candidate)
            .ok()
            .filter(|m| m.is_file() && m.len() == *size)
        else {
            return false;
        };
        let scanned = stamp
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
        let before_scan = |time: std::time::SystemTime| {
            scanned.is_none_or(|t| {
                chrono::DateTime::<Utc>::from(time).timestamp_millis() <= t.timestamp_millis()
            })
        };
        (private_batch
            || (created.is_none_or(before_scan) && meta.created().ok().is_none_or(before_scan)))
            && scan::is_bound_path(&candidate)
    }))
}

pub(super) async fn probe(
    core: &Arc<Core>,
    root: u64,
    raw: &str,
    path: &Path,
    mount: Option<&str>,
) -> Evidence {
    let (core, old, path, mount) = (
        core.clone(),
        PathBuf::from(raw),
        path.to_owned(),
        mount.map(str::to_owned),
    );
    let pending = tokio::task::spawn_blocking(move || {
        let Some(token) = source(&core, &path, mount.as_deref()) else {
            return Evidence::Unavailable;
        };
        match legacy_matches(&core, root, &old, &path, token.starts_with("import:")) {
            Ok(true) => Evidence::Verified(token),
            Ok(false) => Evidence::Conflict,
            Err(_) => Evidence::Unavailable,
        }
    });
    match tokio::time::timeout(Duration::from_secs(4), pending).await {
        Ok(Ok(probe)) => probe,
        _ => Evidence::Unavailable,
    }
}

// Called inside the reconnect transaction, before touching paths or positions.
pub(super) fn accept(db: &Connection, id: u64, raw: &str, token: &str) -> Fallible<bool> {
    let previous = db
        .query_row(
            "SELECT token,cleared FROM local_root_identity WHERE root_id=?",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    if let Some((old, cleared)) = previous {
        if old == token {
            if cleared {
                db.execute(
                    "UPDATE local_root_identity SET cleared=0 WHERE root_id=?",
                    [id],
                )?;
            }
            return Ok(true);
        }
        if !cleared {
            return Ok(false);
        }
        // Only an explicit index removal and a fresh picker grant may reuse
        // this path for a different volume. Isolate its old path-based history
        // and stable IDs, leaving nested active roots untouched.
        let prefix = format!(
            "{}{}",
            raw.trim_end_matches(std::path::MAIN_SEPARATOR),
            std::path::MAIN_SEPARATOR
        );
        if db
            .prepare_cached("SELECT 1 FROM media_files WHERE substr(path,1,length(?1))=?1")?
            .exists([&prefix])?
        {
            return Ok(false);
        }
        let scope = format!(":{}:", uuid::Uuid::new_v4());
        db.execute("UPDATE playback_positions SET file_path=?2||file_path WHERE substr(file_path,1,length(?1))=?1",
            params![prefix, scope])?;
        db.execute(
            "UPDATE local_root_identity SET token=?,scope=?,cleared=0 WHERE root_id=?",
            params![token, scope, id],
        )?;
    } else {
        db.execute(
            "INSERT INTO local_root_identity(root_id,token) VALUES(?,?)",
            params![id, token],
        )?;
    }
    Ok(true)
}

pub(super) struct Source {
    token: String,
    mount: Option<String>,
    #[cfg(windows)]
    ntfs: Option<String>,
    pub scope: String,
}

impl Source {
    pub(super) fn load(core: &Core, root: u64, path: &Path) -> Fallible<Self> {
        #[cfg(windows)]
        let ntfs = ntfs::volume(path);
        let db = lock(&core.db)?;
        Ok(db.query_row(
            "SELECT i.token,r.mount_url,i.scope FROM local_root_identity i
             JOIN library_roots r ON i.root_id=r.id WHERE r.id=? AND r.path=? AND i.cleared=0",
            params![root, path.to_str()],
            |r| {
                Ok(Self {
                    token: r.get(0)?,
                    mount: r.get(1)?,
                    #[cfg(windows)]
                    ntfs,
                    scope: r.get(2)?,
                })
            },
        )?)
    }

    pub(super) fn check(&self, core: &Core, path: &Path) -> Fallible<()> {
        if source(core, path, self.mount.as_deref()).ok_or(WAIT)? != self.token {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

// Keep paths relative to the work. A legitimate NAS or private-container
// rebind then leaves these identities valid without rewriting the manifest.
type Tracks = BTreeMap<String, Option<String>>;

#[derive(Default)]
pub(super) struct TrackMoves {
    pub history: LocalRenames,
    // A decoder can still be writing to the previous absolute path when
    // only a parent directory moved. No queue row changes in that case.
    pub files: BTreeMap<String, (String, String)>,
}

fn check_new_tracks(
    db: &Connection,
    entry: &files::Entry<'_>,
    known: Option<&Tracks>,
) -> Fallible<()> {
    // A nested root can still own the old path's checkpoint. A new
    // stable ID isolates favorites, but cannot isolate a path-only
    // position. Preserve both records if the track IDs disagree.
    let mut shared = db.prepare_cached(
        "SELECT 1 FROM media_files m JOIN works w ON w.id=m.work_id
         JOIN playback_positions p ON p.file_path=m.path
         JOIN local_work_identity i ON i.work_id=m.work_id
         WHERE m.path=?1 AND w.root_id!=?2 AND w.source_type='local'
         AND EXISTS (SELECT 1 FROM json_each(i.tracks) t
                     WHERE t.value=m.relative_path AND t.key!=?3)",
    )?;
    for file in entry.files {
        if let Some(key) = &file.identity {
            if known.is_none_or(|tracks| !tracks.contains_key(key))
                && shared.exists(params![file.path, entry.root, key])?
            {
                return Err(
                    "同名音轨在另一资料库中仍有播放记录，已保留原记录。请为新音轨改名后重试。"
                        .into(),
                );
            }
        }
    }
    Ok(())
}

// Group a vacated folder's old location and unreferenced positions under
// one prefix. Tracks added later must not inherit the previous positions.
fn retire_vacated_paths(
    db: &Connection,
    entry: &files::Entry<'_>,
    former: Option<&str>,
) -> Fallible<()> {
    let prefix = format!(":retired:{}:", uuid::Uuid::new_v4().simple());
    if let Some(former) = former {
        db.prepare_cached(
            "UPDATE local_work_aliases SET location=?1||location WHERE stable_id=?2",
        )?
        .execute(params![prefix, former])?;
    }
    if entry.kind == "folder" {
        // A binary prefix range uses the path index and treats % and _ literally.
        // Single files already displace their exact orphan in move_positions.
        let sep = std::path::MAIN_SEPARATOR;
        let lower = format!("{}{sep}", entry.base);
        let upper = format!("{}{}", entry.base, char::from(sep as u8 + 1));
        db.prepare_cached(
            "UPDATE playback_positions SET file_path=?1||file_path
             WHERE file_path>=?2 AND file_path<?3
             AND NOT EXISTS(SELECT 1 FROM media_files WHERE path=playback_positions.file_path)",
        )?
        .execute(params![prefix, lower, upper])?;
    }
    Ok(())
}

pub(super) struct Manifest {
    token: Option<String>,
    tracks: Tracks,
}

impl Manifest {
    pub(super) fn read(work: &Path, single: bool, files: &[files::IndexedFile]) -> Fallible<Self> {
        let token = if single {
            files[0].identity.clone()
        } else {
            let info = fs::symlink_metadata(work)?;
            if !info.is_dir() {
                return Err(CHANGED.into());
            }
            node(work, &info, None)
        };
        let mut tracks = Tracks::new();
        for file in files {
            if let Some(key) = &file.identity {
                tracks
                    .entry(key.clone())
                    .and_modify(|path| *path = None)
                    .or_insert_with(|| Some(file.relative.clone()));
            }
        }
        Ok(Self { token, tracks })
    }

    pub(super) fn store(
        self,
        db: &Connection,
        entry: files::Entry<'_>,
        relative: &str,
        retry: bool,
        source: &Source,
    ) -> Fallible<Option<(u64, TrackMoves)>> {
        let location = format!("{}:{}{relative}", entry.kind, source.scope);
        // Never fold case. Two entries which differ by case may both exist.
        // Match only a single filesystem object within this root and kind.
        let mut query = db.prepare_cached(
            "SELECT w.id,w.stable_id,w.work_path,i.tracks,i.token FROM works w
             LEFT JOIN local_work_identity i ON w.id=i.work_id
             WHERE w.root_id=?1 AND w.work_kind=?2 AND w.source_type='local'
             AND w.id IN (
               SELECT id FROM works WHERE root_id=?1 AND work_path=?3
               UNION SELECT work_id FROM local_work_identity WHERE token=?4
             ) LIMIT 2",
        )?;
        let alias = db
            .prepare_cached(
                "SELECT a.stable_id, w.id FROM local_work_aliases a
                 LEFT JOIN works w ON w.stable_id=a.stable_id
                 WHERE a.root_id=? AND a.location=?",
            )?
            .query_row(params![entry.root, location], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<u64>>(1)?))
            })
            .optional()?;
        let mut lookup = |token: Option<&str>| {
            let mut rows =
                query.query_map(params![entry.root, entry.kind, entry.base, token], |row| {
                    Ok((
                        row.get::<_, u64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?;
            Ok::<_, rusqlite::Error>((rows.next().transpose()?, rows.next().transpose()?.is_some()))
        };
        let (row, ambiguous) = lookup(self.token.as_deref())?;
        #[cfg(windows)]
        let fallback = if row.is_none() {
            ntfs::moved_file(db, &entry, source.ntfs.as_deref())?
        } else {
            None
        };
        #[cfg(windows)]
        let (row, ambiguous) = match fallback.as_deref() {
            Some(token) => lookup(Some(token))?,
            None => (row, ambiguous),
        };
        // A -> Z, B -> A can be complete before enumeration. Give the old A
        // a chance to reclaim its ID at Z, then reject any remaining conflict.
        if ambiguous && !retry {
            return Ok(None);
        }
        let mut moved = vec![];
        let mut renames = TrackMoves::default();
        let id = if let Some((work, id, old, tracks, previous_token)) = row {
            if ambiguous || matches!(&alias, Some((_, Some(owner))) if *owner != work) {
                return Err(WORK_CONFLICT.into());
            }
            // A different path can only match by a verified identity.
            let same_work =
                previous_token.is_some() && (old != entry.base || previous_token == self.token);
            if !retry && previous_token.is_some() && !same_work {
                return Ok(None);
            }
            // A vacated folder may have checkpoints even if it was never
            // renamed. Reopening the same path must not retire its history.
            let former = match &alias {
                Some((id, None)) => Some(id.as_str()),
                _ => None,
            };
            if former.is_some() || (old != entry.base && entry.kind == "folder") {
                if !same_work {
                    return Err(WORK_CONFLICT.into());
                }
                retire_vacated_paths(db, &entry, former)?;
            }
            if let Some(tracks) = tracks {
                let previous: Tracks = serde_json::from_str(&tracks)?;
                let changed = previous != self.tracks;
                #[cfg(windows)]
                let previous = if same_work && changed {
                    ntfs::match_tracks(
                        db,
                        &entry,
                        work,
                        source.ntfs.as_deref(),
                        previous,
                        &self.tracks,
                    )?
                } else {
                    previous
                };
                if changed {
                    check_new_tracks(db, &entry, Some(&previous))?;
                }
                if old != entry.base || changed {
                    moved = self.move_positions(
                        db,
                        work,
                        &entry,
                        &previous,
                        same_work.then_some(&mut renames),
                    )?;
                }
            }
            id
        } else if let Some((alias, owner)) = alias {
            if owner.is_some() {
                return Err(WORK_CONFLICT.into());
            }
            check_new_tracks(db, &entry, None)?;
            alias
        } else if db
            .prepare_cached(
                "SELECT 1 FROM works WHERE stable_id=?1
                             UNION ALL SELECT 1 FROM local_work_aliases WHERE stable_id=?1",
            )?
            .exists([entry.id])?
        {
            check_new_tracks(db, &entry, None)?;
            // The original path may be reused after a rename. Never steal the
            // other work's favorites, even for two NFC-equivalent spellings.
            format!("{}:{}", entry.id, uuid::Uuid::new_v4())
        } else {
            entry.id.to_owned()
        };
        if id != entry.id {
            db.prepare_cached("INSERT INTO local_work_aliases(root_id,location,stable_id) VALUES(?,?,?)
                ON CONFLICT(stable_id) DO UPDATE SET location=excluded.location WHERE location!=excluded.location")?
                .execute(params![entry.root,location,id])?;
        } else {
            db.prepare_cached("DELETE FROM local_work_aliases WHERE stable_id=?")?
                .execute([&id])?;
        }
        let work = files::store(db, files::Entry { id: &id, ..entry }, false)?;
        for path in moved {
            db.execute(
                "DELETE FROM playback_positions WHERE file_path=?1
                AND NOT EXISTS(SELECT 1 FROM media_files WHERE path=?1)",
                [path],
            )?;
        }
        let tracks = serde_json::to_string(&self.tracks)?;
        db.prepare_cached(
            "INSERT INTO local_work_identity(work_id,token,tracks) VALUES(?,?,?)
            ON CONFLICT(work_id) DO UPDATE SET token=excluded.token,tracks=excluded.tracks
            WHERE token IS NOT excluded.token OR tracks!=excluded.tracks",
        )?
        .execute(params![work, self.token, tracks])?;
        Ok(Some((work, renames)))
    }

    fn move_positions(
        &self,
        db: &Connection,
        work: u64,
        entry: &files::Entry<'_>,
        old: &Tracks,
        mut renames: Option<&mut TrackMoves>,
    ) -> Fallible<Vec<String>> {
        let old_names: BTreeMap<_, _> = old
            .iter()
            .filter_map(|(key, relative)| {
                let previous = relative.as_deref()?;
                let current = self.tracks.get(key)?.as_deref()?;
                Some((previous, (current, key)))
            })
            .collect();
        let new_paths: BTreeMap<_, _> = entry
            .files
            .iter()
            .map(|f| (f.relative.as_str(), (f.path.as_str(), f.kind.as_str())))
            .collect();
        let occupied: std::collections::HashSet<_> =
            new_paths.values().map(|(path, _)| *path).collect();
        let mut q = db.prepare_cached(
            "SELECT path,relative_path,type FROM media_files
             WHERE work_id=? AND type IN ('audio','video')",
        )?;
        let mut rows = q.query([work])?;
        let mut moved = vec![];
        while let Some(row) = rows.next()? {
            let path = row.get::<_, String>(0)?;
            let relative = row.get_ref(1)?.as_str()?;
            let Some((name, key)) = old_names.get(relative) else {
                continue;
            };
            let Some((next, kind)) = new_paths.get(name) else {
                continue;
            };
            if path == *next {
                continue;
            }
            // A manual order can include tracks that have never been played.
            if *kind == row.get_ref(2)?.as_str()? {
                if let Some(moves) = renames.as_deref_mut() {
                    moves.files.insert(
                        format!("0:{kind}:{relative}"),
                        (format!("0:{kind}:{name}"), (*next).to_owned()),
                    );
                    if relative != *name {
                        moves.history.record(kind, relative, name);
                    }
                }
            }
            if !db
                .prepare_cached("SELECT 1 FROM playback_positions WHERE file_path IN (?,?)")?
                .exists(params![path, next])?
            {
                continue;
            }
            // A swap or an already occupied destination needs explicit
            // resolution. Moving one key first would silently mix histories.
            // A parent and separately selected nested root may already
            // point at the very same renamed object.
            if occupied.contains(path.as_str())
                || db
                    .prepare_cached("SELECT 1 FROM media_files m
                        LEFT JOIN local_work_identity i ON m.work_id=i.work_id
                        WHERE m.path=?1 AND NOT EXISTS(
                            SELECT 1 FROM json_each(i.tracks) t WHERE t.key=?2 AND t.value=m.relative_path
                        )")?
                    .exists(params![next,key])?
            {
                return Err(
                    "音轨改名后与原有路径冲突，已保留原记录。请将音轨改为独立文件名后重试。".into(),
                );
            }
            // A deleted file can have a newer orphan checkpoint at this name.
            // It is unrelated to the confirmed move. Only a live reference to
            // the very same file (e.g. a nested root) can win by timestamp.
            db.prepare_cached("UPDATE playback_positions SET file_path=':retired:'||hex(randomblob(16))||':'||file_path
                WHERE file_path=?1 AND NOT EXISTS(SELECT 1 FROM media_files WHERE path=?1)")?.execute([next])?;
            db.prepare_cached("INSERT INTO playback_positions(file_path,position_ms,duration_ms,updated_at)
                SELECT ?1,position_ms,duration_ms,updated_at FROM playback_positions WHERE file_path=?2
                ON CONFLICT(file_path) DO UPDATE SET position_ms=excluded.position_ms,duration_ms=excluded.duration_ms,
                updated_at=excluded.updated_at WHERE excluded.updated_at>=playback_positions.updated_at")?
                .execute(params![next,path])?;
            moved.push(path);
        }
        Ok(moved)
    }
}

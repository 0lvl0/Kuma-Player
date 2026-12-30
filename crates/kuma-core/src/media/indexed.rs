//! A local link names a work and a path digest, not its mutable track number.
//! Use the existing index for authorization and retain no paths per visit.
use super::{digest, Gateway, Remote};
use rusqlite::{params, Connection};
use std::sync::atomic::{AtomicU64, Ordering};

// Only a hint for the primary-key lookup. Concurrent updates and collisions
// are harmless: the digest is always verified against the current catalog.
pub(super) type Hints = [AtomicU64; 1024];

#[derive(Clone)]
pub(super) struct Indexed {
    work: u64,
    cover: bool,
    hash: String,
}

/// Numeric Kikoeru and ASMR covers have exact paths derivable from the active root.
/// Keep the full account-scoped digest so a stale link cannot follow a root
/// rename, point at a different work or cross a sign-in boundary.
#[derive(Clone)]
pub(super) struct Cover {
    root: u64,
    work: u64,
    hash: String,
}

impl Cover {
    pub(super) fn parse(id: &str) -> Option<Self> {
        let id = id.strip_prefix("image")?;
        if id.len() != 96 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        Some(Self {
            root: u64::from_str_radix(&id[..16], 16).ok()?,
            work: u64::from_str_radix(&id[16..32], 16).ok()?,
            hash: id[32..].to_owned(),
        })
    }

    pub(super) fn resolve(&self, db: &Connection) -> Option<Remote> {
        let (url, scope) = crate::kikoeru::registered_cover(db, self.root, self.work)?;
        let source = Remote::from_track(&url, &scope, false, &serde_json::Value::Null);
        (source.key == self.hash).then_some(source)
    }
}

impl Gateway {
    pub(crate) fn cover(&self, root: u64, work: u64, scope: &str, url: &str) -> String {
        self.route(
            &format!("image{root:016x}{work:016x}{}", digest(scope, url)),
            url.split(['?', '#']).next().unwrap_or(url),
        )
    }

    pub(crate) fn indexed(&self, work: u64, slot: Option<u64>, path: &str) -> String {
        let hash = digest("local", path);
        if let Some(index) = slot {
            self.hint(&hash).store(index, Ordering::Relaxed);
        }
        let id = format!("{work:016x}{}{hash}", u8::from(slot.is_none()));
        self.local_route(&id, path)
    }

    fn hint(&self, hash: &str) -> &AtomicU64 {
        let bucket = usize::from_str_radix(&hash[..4], 16).expect("hex digest");
        &self.slots[bucket % self.slots.len()]
    }
}

impl Indexed {
    pub(super) fn parse(id: &str) -> Option<Self> {
        if id.len() != 81 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        Some(Self {
            work: u64::from_str_radix(&id[..16], 16).ok()?,
            cover: match id.as_bytes()[16] {
                b'0' => false,
                b'1' => true,
                _ => return None,
            },
            hash: id[17..].to_owned(),
        })
    }

    pub(super) fn resolve(&self, gateway: &Gateway, db: &Connection) -> Option<String> {
        let matches = |path: &String| digest("local", path) == self.hash;
        if self.cover {
            return db
                .prepare_cached(
                    "SELECT cover_path FROM works w JOIN library_roots r ON w.root_id=r.id
                 WHERE w.id=? AND r.type IN ('local','dlsite') AND r.status!='removed'",
                )
                .ok()?
                .query_row([self.work], |r| r.get(0))
                .ok()
                .filter(matches);
        }
        let hint = gateway.hint(&self.hash);
        let path: Option<String> = db.prepare_cached(
            "SELECT f.path FROM media_files f JOIN works w ON f.work_id=w.id
             JOIN library_roots r ON w.root_id=r.id
             WHERE w.id=? AND f.sort_order=? AND r.type IN ('local','dlsite') AND r.status!='removed'"
        ).ok()?.query_row(params![self.work, hint.load(Ordering::Relaxed)], |r| r.get(0)).ok();
        if let Some(path) = path.filter(matches) {
            return Some(path);
        }
        // A rescan can shift the playing track. Refresh its hint for subsequent
        // byte ranges, but never let the old URL play a replacement track.
        let mut query = db
            .prepare_cached(
                "SELECT f.path,f.sort_order FROM media_files f JOIN works w ON f.work_id=w.id
             JOIN library_roots r ON w.root_id=r.id
             WHERE w.id=? AND r.type IN ('local','dlsite') AND r.status!='removed'",
            )
            .ok()?;
        let mut rows = query.query([self.work]).ok()?;
        while let Some(row) = rows.next().ok()? {
            let path = row.get(0).ok()?;
            if matches(&path) {
                hint.store(row.get(1).ok()?, Ordering::Relaxed);
                return Some(path);
            }
        }
        None
    }
}

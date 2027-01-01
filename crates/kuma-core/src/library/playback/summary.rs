//! A checkpoint always commits both the exact position and the card. Keep the
//! contribution of the OTHER tracks in the current work, never a position
//! delta. This also handles a seek to zero and duration corrections exactly.
use super::*;
use rusqlite::{Transaction, TransactionBehavior};

/// No file/URL, credential, or catalog-sized collection is retained. Invalidate
/// on any intervening write, including replacement of a work with the same id.
pub(crate) struct Summary {
    changes: u64,
    data_version: i64,
    work: u64,
    slot: i64,
    selector: Option<Selector>,
    others: Totals,
}

#[derive(Clone, Copy, PartialEq)]
struct Selector {
    by_id: bool,
    by_kind: bool,
}

pub(super) struct Checkpoint<'a> {
    tx: Transaction<'a>,
    snapshot: MutexGuard<'a, Option<Summary>>,
    data_version: i64,
    selector: Option<Selector>,
}

impl<'a> Checkpoint<'a> {
    pub(super) fn begin(core: &'a Core, db: &'a Connection) -> Fallible<Self> {
        // Hold the writer reservation before reading the version or resolving
        // the index. No other connection may commit between validation and use.
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
        let data_version = tx
            .prepare_cached("PRAGMA main.data_version")?
            .query_row([], |r| r.get(0))?;
        let mut snapshot = lock(&core.playback_summary)?;
        if snapshot
            .as_ref()
            .is_some_and(|s| s.changes != tx.total_changes() || s.data_version != data_version)
        {
            *snapshot = None;
        }
        Ok(Self {
            tx,
            snapshot,
            data_version,
            selector: None,
        })
    }

    /// The prior unique remote match is a primary-key hint only. Recheck all
    /// supplied fields and the root status. A different selector can introduce
    /// ambiguity (e.g. dropping a media id). Multiple directory entries may
    /// share a position, so check for a second distinct durable path.
    pub(super) fn indexed_path(
        &mut self,
        id: &str,
        relative: &str,
        media_id: Option<&str>,
        kind: Option<&str>,
        current_path: Option<&str>,
    ) -> Fallible<Option<String>> {
        let selector = Selector {
            by_id: media_id.is_some(),
            by_kind: kind.is_some(),
        };
        let hint = self
            .snapshot
            .as_ref()
            .filter(|s| s.selector == Some(selector));
        let mut query = self.tx.prepare_cached(
            "SELECT DISTINCT m.path FROM media_files m JOIN works w ON w.id=m.work_id
              JOIN library_roots r ON r.id=w.root_id
              WHERE w.stable_id=?1 AND m.relative_path=?2 AND r.type='kikoeru' AND r.status!='removed'
               AND m.type IN ('audio','video') AND (?3 IS NULL OR m.remote_id=?3)
               AND (?4 IS NULL OR m.type=?4) AND m.sort_order BETWEEN ?5 AND ?6
               AND (?7 IS NULL OR m.work_id=?7) LIMIT 2",
        )?;
        if let Some(s) = hint {
            let path = query
                .query_row(
                    params![id, relative, media_id, kind, s.slot, s.slot, s.work],
                    |r| r.get(0),
                )
                .optional()?;
            if path.is_some() {
                self.selector = Some(selector);
                return Ok(path);
            }
        }
        let mut rows = query.query(params![
            id,
            relative,
            media_id,
            kind,
            i64::MIN,
            i64::MAX,
            None::<u64>
        ])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let path = row.get(0)?;
        if rows.next()?.is_some() {
            // A shared name and media ID can identify multiple recordings.
            // Accept only a single exact indexed path, never a selector hint
            // for subsequent writes to a different recording.
            let (Some(exact), Some(media), Some(kind)) = (current_path, media_id, kind) else {
                return Ok(None);
            };
            let unique = self.tx.prepare_cached(
                "SELECT count(*)=1 FROM media_files WHERE work_id=(SELECT id FROM works WHERE stable_id=?1)
                 AND relative_path=?2 AND remote_id=?3 AND type=?4 AND path=?5",
            )?.query_row(params![id,relative,media,kind,exact], |r| r.get::<_, bool>(0))?;
            return Ok(unique.then(|| exact.to_owned()));
        }
        self.selector = Some(selector);
        Ok(Some(path))
    }

    pub(super) fn write(
        mut self,
        path: &str,
        work: Option<&str>,
        pos: u64,
        duration: Option<u64>,
    ) -> Fallible<Option<f64>> {
        let stamp = now();
        let tx = &self.tx;
        let previous = self.snapshot.take();
        tx.prepare_cached(
            "INSERT INTO playback_positions VALUES (?,?,?,?) ON CONFLICT(file_path) DO UPDATE SET
             position_ms=excluded.position_ms,duration_ms=excluded.duration_ms,updated_at=excluded.updated_at",
        )?.execute(params![path, pos, duration, stamp])?;
        if duration.unwrap_or(0) > 0 {
            tx.prepare_cached(
                "UPDATE media_files SET duration_ms=?1 WHERE path=?2 AND coalesce(duration_ms,0)=0
                  AND (?3 IS NULL OR work_id=(SELECT id FROM works WHERE stable_id=?3))",
            )?
            .execute(params![duration, path, work])?;
        }
        let played_at = (pos > 0).then_some(stamp.as_str());
        let check_shared = work.is_some() && pos == 0;
        let next = if let Some(file) = unique_file(tx, path)? {
            let others = match previous {
                Some(s) if (s.work, s.slot) == (file.work, file.slot) => s.others,
                _ => Totals::read(tx, file.work, Some(file.slot))?,
            };
            let length = duration.filter(|d| *d > 0).unwrap_or(file.duration);
            let length = if file.remote || pos > 0 { length } else { 0 };
            let mut all = others;
            all.played = all
                .played
                .checked_add(pos.min(length))
                .ok_or("播放进度过大。")?;
            all.duration = all.duration.checked_add(length).ok_or("作品时长过大。")?;
            all.update(tx, file.work, played_at, Some(file.slot), check_shared)?;
            Some(Summary {
                changes: tx.total_changes(),
                data_version: self.data_version,
                work: file.work,
                slot: file.slot,
                selector: self.selector,
                others,
            })
        } else {
            // Each occurrence contributes to its work's duration. An indexed
            // checkpoint belongs to the selected work even when others share
            // its URL. Path-only writers still update all matching works.
            let mut q = tx.prepare_cached(
                "SELECT DISTINCT work_id FROM media_files WHERE path=?1
                  AND (?2 IS NULL OR work_id=(SELECT id FROM works WHERE stable_id=?2))",
            )?;
            let mut rows = q.query(params![path, work])?;
            while let Some(row) = rows.next()? {
                let id = row.get(0)?;
                Totals::read(tx, id, None)?.update(tx, id, played_at, None, check_shared)?;
            }
            None
        };
        let fraction = work
            .map(|stable| {
                tx.prepare_cached("SELECT progress FROM works WHERE stable_id=?")?
                    .query_row([stable], |r| r.get(0))
            })
            .transpose()?;
        self.tx.commit()?;
        *self.snapshot = next;
        Ok(fraction)
    }
}

struct File {
    work: u64,
    slot: i64,
    duration: u64,
    remote: bool,
}

fn unique_file(db: &Connection, path: &str) -> Fallible<Option<File>> {
    let mut query = db.prepare_cached(
        "SELECT f.work_id,f.sort_order,coalesce(f.duration_ms,0),w.source_type='kikoeru',
          f.type IN ('audio','video') FROM media_files f JOIN works w ON w.id=f.work_id
          WHERE f.path=?1 LIMIT 2",
    )?;
    let mut rows = query.query([path])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    if !row.get::<_, bool>(4)? {
        return Ok(None);
    }
    let file = File {
        work: row.get(0)?,
        slot: row.get(1)?,
        duration: row.get(2)?,
        remote: row.get(3)?,
    };
    Ok(rows.next()?.is_none().then_some(file))
}

#[derive(Clone, Copy)]
struct Totals {
    played: u64,
    duration: u64,
    latest: Option<i64>,
}

impl Totals {
    fn read(db: &Connection, work: u64, except: Option<i64>) -> Fallible<Self> {
        // Local works may lack durations for unplayed tracks. Use the former
        // denominator rule there and the entire known runtime for remote works.
        let (played, duration) = db.prepare_cached(
            "SELECT coalesce(sum(min(coalesce(pp.position_ms,0),coalesce(nullif(pp.duration_ms,0),f.duration_ms))),0),
                    coalesce(sum(coalesce(nullif(pp.duration_ms,0),f.duration_ms)),0)
             FROM media_files f LEFT JOIN playback_positions pp ON f.path=pp.file_path
             WHERE f.work_id=?1 AND (?2 IS NULL OR f.sort_order!=?2) AND f.type IN ('audio','video')
              AND coalesce(nullif(pp.duration_ms,0),f.duration_ms)>0
              AND ((SELECT source_type FROM works WHERE id=?1)='kikoeru' OR pp.position_ms>0)",
        )?.query_row(params![work, except], |r| Ok((r.get(0)?,r.get(1)?)))?;
        let latest = db.prepare_cached(
            "SELECT f.sort_order FROM media_files f JOIN playback_positions pp ON pp.file_path=f.path
             WHERE f.work_id=?1 AND (?2 IS NULL OR f.sort_order!=?2) AND f.type IN ('audio','video') AND pp.position_ms>0
             ORDER BY pp.updated_at DESC,pp.rowid DESC LIMIT 1",
        )?.query_row(params![work, except], |r| r.get(0)).optional()?;
        Ok(Self {
            played,
            duration,
            latest,
        })
    }

    fn update(
        &self,
        db: &Connection,
        work: u64,
        played_at: Option<&str>,
        current: Option<i64>,
        check_shared: bool,
    ) -> Fallible<()> {
        if check_shared && self.latest.is_some() && shared_positions_only(db, work)? {
            return Ok(());
        }
        // Compare the two candidates in SQLite with the same ordering as the
        // full query. Equal millisecond stamps and clock changes are valid.
        db.prepare_cached(
            "UPDATE works SET last_played_at=coalesce(?2,last_played_at),
             progress=coalesce(?3*1.0/nullif(?4,0),0),
             last_track=(SELECT f.relative_path FROM media_files f JOIN playback_positions pp ON pp.file_path=f.path
              WHERE f.work_id=?1 AND f.sort_order IN (?5,?6) AND pp.position_ms>0
              ORDER BY pp.updated_at DESC,pp.rowid DESC LIMIT 1)
             WHERE id=?1",
        )?.execute(params![work, played_at, self.played, self.duration, self.latest, current])?;
        Ok(())
    }
}

// Reindexing or saving zero for a queued work can encounter a position
// from another work. An unshared path still restores a background play
// saved before the renderer indexed the work.
fn shared_positions_only(db: &Connection, work: u64) -> Fallible<bool> {
    Ok(db.prepare_cached(
        "WITH played AS (
            SELECT DISTINCT f.path FROM media_files f JOIN playback_positions p ON p.file_path=f.path
            WHERE f.work_id=?1 AND f.type IN ('audio','video') AND p.position_ms>0
         )
         SELECT EXISTS(
            SELECT 1 FROM works WHERE id=?1 AND source_type='kikoeru'
            AND last_played_at IS NULL AND last_track IS NULL AND progress=0
            AND NOT EXISTS (
                SELECT 1 FROM played p WHERE NOT EXISTS (
                    SELECT 1 FROM media_files other WHERE other.path=p.path
                    AND other.work_id!=?1 AND other.type IN ('audio','video')
                )
            )
         )",
    )?.query_row([work], |r| r.get(0))?)
}

pub(super) fn recompute(db: &Connection, work: u64, played_at: Option<&str>) -> Fallible<()> {
    Totals::read(db, work, None)?.update(db, work, played_at, None, played_at.is_none())
}

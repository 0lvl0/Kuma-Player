mod edit;
mod history;
pub(super) use history::History;

use crate::{
    kikoeru, library,
    playback_plan::{decide, Plan, Repeat},
    Core,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, MutexGuard},
};

const MAX_TRACKS: usize = 50_000;

// The queue owns one immutable row per occurrence. Edits move pointers, and
// the blocking database worker only takes a short-lived handle to its item.
pub(crate) struct Track {
    pub work: Arc<Work>,
    pub url: Box<str>,
    pub relative_path: Box<str>,
    pub media_id: Option<Box<str>>,
    kind: MediaKind,
    size_bytes: Option<u64>,
    title: TrackTitle,
    pub(super) occurrence: u32,
}

#[derive(Eq, PartialEq, Hash)]
pub(crate) struct Work {
    pub work_id: String,
    pub album: String,
    pub artist: String,
    pub artwork: Option<String>,
}

// Deserialize the flat wire schema once. A workRef row never builds a
// temporary Work or an auxiliary serde flatten map.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrackRow {
    work_id: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    artist: String,
    artwork: Option<String>,
    url: Box<str>,
    relative_path: Box<str>,
    media_id: Option<Box<str>>,
    #[serde(rename = "type")]
    kind: MediaKind,
    size_bytes: Option<u64>,
    #[serde(default)]
    title: Box<str>,
    #[serde(default)]
    occurrence: u32,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum MediaKind {
    Audio,
    Video,
}

// Store a second string only when the display title differs from both
// the durable relative path and the filename stem. Paths can come from
// Windows even on Apple platforms. Never normalize an explicit custom title.
enum TrackTitle {
    RelativePath,
    Stem,
    Custom(Box<str>),
}

fn stem(path: &str) -> &str {
    let file = path.rsplit(['/', '\\']).next().unwrap_or(path);
    file.rsplit_once('.').map_or(file, |(name, _)| name)
}

impl TrackRow {
    fn finish(self, owner: Option<Arc<Work>>) -> Track {
        let title = if self.title == self.relative_path {
            TrackTitle::RelativePath
        } else if self.title.as_ref() == stem(&self.relative_path) {
            TrackTitle::Stem
        } else {
            TrackTitle::Custom(self.title)
        };
        Track {
            work: owner.unwrap_or_else(|| {
                Arc::new(Work {
                    work_id: self.work_id,
                    album: self.album,
                    artist: self.artist,
                    artwork: self.artwork,
                })
            }),
            url: self.url,
            relative_path: self.relative_path,
            media_id: self.media_id,
            kind: self.kind,
            occurrence: self.occurrence,
            size_bytes: self.size_bytes,
            title,
        }
    }
}

impl<'de> Deserialize<'de> for Track {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        Ok(TrackRow::deserialize(input)?.finish(None))
    }
}

impl Track {
    pub(crate) fn kind(&self) -> &'static str {
        match self.kind {
            MediaKind::Audio => "audio",
            MediaKind::Video => "video",
        }
    }

    pub(super) fn title(&self) -> &str {
        match &self.title {
            TrackTitle::RelativePath => &self.relative_path,
            TrackTitle::Stem => stem(&self.relative_path),
            TrackTitle::Custom(label) => label,
        }
    }

    fn valid(&self, core: &Core) -> bool {
        self.valid_media(core)
            && self
                .work
                .artwork
                .as_ref()
                .is_none_or(|s| !s.contains('\0') && core.media.valid_queue_url(s))
            && self.work.album.len() <= 32768
            && self.work.artist.len() <= 32768
    }

    fn valid_media(&self, core: &Core) -> bool {
        let valid = |s: &str, max| !s.is_empty() && s.len() <= max && !s.contains('\0');
        valid(&self.work.work_id, 8192)
            && !self.url.is_empty()
            && !self.url.contains('\0')
            && core.media.valid_queue_url(&self.url)
            && valid(&self.relative_path, 32768)
            && self.media_id.as_deref().is_none_or(|s| valid(s, 8192))
            && self.title().len() <= 32768
            && self.occurrence < MAX_TRACKS as u32
    }

    fn root(&self) -> Option<u64> {
        self.work
            .work_id
            .strip_prefix("kikoeru:root-")?
            .split_once(':')?
            .0
            .parse()
            .ok()
    }

    fn same_track(&self, other: &Track) -> bool {
        self.work.work_id == other.work.work_id
            && self.kind == other.kind
            && self.relative_path == other.relative_path
            && self.media_id == other.media_id
            && self.occurrence == other.occurrence
    }

    fn media(&self) -> Value {
        json!({"url":self.url,"workId":self.work.work_id,"type":self.kind(),
            "relativePath":self.relative_path,"mediaId":self.media_id,"sizeBytes":self.size_bytes})
    }
}

#[derive(Default)]
pub(super) struct Queue {
    pub tracks: Vec<Arc<Track>>,
    pub index: u32,
    pub repeat_mode: Repeat,
    scopes: HashMap<u64, String>,
    persistent: bool,
    pub(super) started: bool,
    pending_history: Option<History>,
    pub(super) temporary: bool,
    pub(super) from_file_tree: bool,
    pub(super) one_off_index: Option<u32>,
}

impl Queue {
    pub fn parse(core: &Core, mut input: Value, previous: Option<&Self>) -> Result<Self, String> {
        const INVALID: &str = "播放队列参数无效。";
        let index = u32::deserialize(&input["index"]).map_err(|_| INVALID)?;
        let repeat_mode = Repeat::deserialize(&input["repeatMode"]).map_err(|_| INVALID)?;
        let rows = input
            .get_mut("tracks")
            .and_then(Value::as_array_mut)
            .filter(|rows| rows.len() <= MAX_TRACKS && (index as usize) < rows.len())
            .ok_or(INVALID)?;
        let mut queue = Self {
            tracks: Vec::with_capacity(rows.len()),
            index,
            repeat_mode,
            ..Default::default()
        };
        // A reference can name only a complete, already validated row in
        // this snapshot. It never grants access to that row's media URL.
        let mut owners = HashMap::<usize, Arc<Work>>::new();
        let mut works = HashSet::new();
        for (i, row) in rows.iter_mut().enumerate() {
            let fields = row.as_object_mut().ok_or(INVALID)?;
            let reference = fields.remove("workRef");
            if let Some(reference) = reference {
                let owner = usize::deserialize(reference).map_err(|_| INVALID)?;
                let work = owners.get(&owner).ok_or(INVALID)?;
                if ["album", "artist", "artwork"]
                    .iter()
                    .any(|k| fields.contains_key(*k))
                {
                    return Err(INVALID.into());
                }
                let row = TrackRow::deserialize(row.take()).map_err(|_| INVALID)?;
                if row.work_id != work.work_id {
                    return Err(INVALID.into());
                }
                let track = row.finish(Some(Arc::clone(work)));
                if !track.valid_media(core) {
                    return Err(INVALID.into());
                }
                queue.tracks.push(Arc::new(track));
            } else {
                let mut track = Track::deserialize(row.take()).map_err(|_| INVALID)?;
                if !track.valid(core) {
                    return Err(INVALID.into());
                }
                if let Some(work) = works.get(&track.work) {
                    track.work = Arc::clone(work);
                } else {
                    works.insert(Arc::clone(&track.work));
                }
                owners.insert(i, Arc::clone(&track.work));
                queue.tracks.push(Arc::new(track));
            }
        }
        // Background advancement may have beaten an edit sent by the WebView.
        // Retain the actual track and clock even if its URL was refreshed.
        if let Some(previous) = previous {
            let old = previous.current().ok_or(INVALID)?;
            // A repeated URL at the old ordinal can belong to another row
            // after a directory move. Only the first occurrence has no
            // earlier namesakes that can shift its rank.
            let unchanged = queue
                .current()
                .is_some_and(|track| track.same_track(old) && track.url == old.url);
            if !unchanged || (old.media_id.is_some() && old.occurrence > 0) {
                queue.index = queue
                    .remapped_index(previous, old)
                    .ok_or("当前音轨已不在更新后的队列中。")? as u32;
            }
        }
        Ok(queue)
    }

    // A directory refresh can remove an earlier namesake, changing the
    // ordinal of the playing row. Never use the requested index as evidence:
    // the host may already have advanced. Require a unique match on both sides.
    fn remapped_index(&self, previous: &Self, old: &Track) -> Option<usize> {
        let ordinal = || self.tracks.iter().position(|t| t.same_track(old));
        if old.media_id.is_none() {
            return ordinal();
        }
        let same_media = |t: &Track| {
            t.work.work_id == old.work.work_id && t.kind == old.kind && t.media_id == old.media_id
        };
        let unique = |matches: &dyn Fn(&Track) -> bool| {
            if previous
                .tracks
                .iter()
                .filter(|t| matches(t))
                .nth(1)
                .is_some()
            {
                return None;
            }
            let mut indices = self.tracks.iter().enumerate().filter(|(_, t)| matches(t));
            let (index, _) = indices.next()?;
            indices.next().is_none().then_some(index)
        };
        let namesake = |t: &Track| same_media(t) && t.relative_path == old.relative_path;
        if let Some(index) = unique(&|t| namesake(t) && t.url == old.url) {
            return Some(index);
        }
        let before = previous.tracks.iter().filter(|t| namesake(t));
        if before.clone().nth(1).is_none() {
            return ordinal()
                .or_else(|| unique(&namesake))
                .or_else(|| unique(&same_media));
        }

        // A sibling may have moved into the old ordinal while only this
        // track's URL changed. Reserve unambiguous matches on both sides.
        #[derive(Default)]
        struct Link {
            old_count: u32,
            new_count: u32,
            from: u32,
            to: u32,
        }
        let mut fixed = HashMap::<&str, Link>::new();
        for t in before.clone() {
            let link = fixed.entry(&t.url).or_default();
            link.old_count += 1;
            link.from = t.occurrence;
        }
        for t in self.tracks.iter().filter(|t| namesake(t)) {
            if let Some(link) = fixed.get_mut(t.url.as_ref()) {
                link.new_count += 1;
                link.to = t.occurrence;
            }
        }
        fixed.retain(|_, link| link.old_count == 1 && link.new_count == 1);
        // A selection can have gaps. With no proven move, keep the ordinal.
        if fixed.values().all(|link| link.from == link.to) {
            return ordinal();
        }

        // Pair the remainder in directory order, independent of queue moves.
        let free = |t: &Track| !fixed.contains_key(t.url.as_ref());
        let rank = before
            .filter(|t| t.occurrence < old.occurrence && free(t))
            .count();
        let mut choices: Vec<_> = self
            .tracks
            .iter()
            .enumerate()
            .filter(|(_, t)| namesake(t) && free(t))
            .map(|(i, t)| (t.occurrence, i))
            .collect();
        choices.sort_unstable();
        choices.get(rank).map(|&(_, i)| i)
    }

    pub async fn bind(&mut self, core: &Arc<Core>, previous: Option<&Self>) {
        if !self.tracks.iter().any(|t| t.root().is_some()) {
            return;
        }
        self.scopes = Self::bound_scopes(core, previous).await;
    }

    pub(super) fn retain_history(&mut self, old: &mut Self) {
        self.from_file_tree = old.from_file_tree;
        // An older host can refresh URLs without sending a history layout.
        // Cursor writes are safe only when the durable order is still exact.
        self.temporary = old.temporary
            || self
                .tracks
                .iter()
                .any(|item| item.work.work_id != self.tracks[0].work.work_id);
        let same_order = !self.temporary
            && self.tracks.len() == old.tracks.len()
            && self
                .tracks
                .iter()
                .zip(&old.tracks)
                .all(|(a, b)| a.same_track(b));
        self.persistent = same_order && old.persistent;
        if same_order {
            self.one_off_index = old.one_off_index;
            self.pending_history = old.pending_history.take();
        }
    }

    async fn bound_scopes(core: &Arc<Core>, previous: Option<&Self>) -> HashMap<u64, String> {
        let owner = core.clone();
        let mut scopes = tokio::task::spawn_blocking(move || kikoeru::playback_scopes(&owner))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        if let Some(old) = previous {
            // Reordering or refreshing links must not change the account bound
            // to tracks that were already queued before the account switched.
            for track in &old.tracks {
                if let Some(root) = track.root() {
                    if let Some(scope) = old.scopes.get(&root) {
                        if scopes.get(&root) != Some(scope) {
                            scopes.insert(root, scope.clone());
                        }
                    } else {
                        scopes.remove(&root);
                    }
                }
            }
        }
        scopes
    }

    pub fn current(&self) -> Option<&Track> {
        self.tracks.get(self.index as usize).map(AsRef::as_ref)
    }

    pub fn plan(&self) -> Plan {
        let len = self.tracks.len() as u32;
        let Some(skip) = self.one_off_index.filter(|i| *i < len && *i != self.index) else {
            return decide(len, self.index, self.repeat_mode);
        };
        // Keep WebView positions stable while asleep. After leaving the
        // extra row, compute skips and repeat on the original order alone.
        let index = self.index - u32::from(self.index > skip);
        let mut plan = decide(len - 1, index, self.repeat_mode);
        let expand = |i: u32| i + u32::from(i >= skip);
        plan.previous = plan.previous.map(expand);
        plan.next = plan.next.map(expand);
        plan.advance = plan.advance.map(expand);
        plan
    }

    /// Validate the entire permutation before moving rows along its cycles.
    fn permute(&mut self, order: &Value) -> Result<(), String> {
        const INVALID: &str = "播放队列顺序无效。";
        let len = self.tracks.len();
        let order = order
            .as_array()
            .filter(|items| items.len() == len)
            .ok_or(INVALID)?;
        let mut destination = vec![u32::MAX; len];
        for (new, value) in order.iter().enumerate() {
            let old = value.as_u64().filter(|i| *i < len as u64).ok_or(INVALID)? as usize;
            if destination[old] != u32::MAX {
                return Err(INVALID.into());
            }
            destination[old] = new as u32;
        }
        // The decoder may have advanced while the view was preparing
        // this edit. Preserve its exact occurrence, including duplicates.
        self.index = destination[self.index as usize];
        for slot in 0..len {
            while destination[slot] as usize != slot {
                let target = destination[slot] as usize;
                self.tracks.swap(slot, target);
                destination.swap(slot, target);
            }
        }
        Ok(())
    }

    fn scope(&self, track: &Track) -> Option<String> {
        self.scopes.get(&track.root()?).cloned()
    }

    pub fn prefetch(&self, core: &Arc<Core>) -> Option<tokio::task::JoinHandle<()>> {
        let next = &self.tracks[self.plan().advance? as usize];
        if next.kind != MediaKind::Audio {
            return None;
        }
        let scope = self.scope(next)?;
        let payload = next.media();
        let core = core.clone();
        Some(tokio::spawn(async move {
            let _ = core
                .media
                .prefetch_audio(&core, &payload, payload["workId"].as_str(), Some(&scope))
                .await;
        }))
    }

    // Work with a single item only. Neither the decoder nor a blocking task
    // retains the rest of the queue, including after a rapid skip or stop.
    async fn access<T: Send + 'static>(
        &self,
        core: &Arc<Core>,
        if_busy: Option<T>,
        f: impl FnOnce(
                &Arc<Core>,
                MutexGuard<'_, rusqlite::Connection>,
                &Track,
                Option<&str>,
                String,
            ) -> T
            + Send
            + 'static,
    ) -> Option<T> {
        let item = Arc::clone(self.tracks.get(self.index as usize)?);
        let scope = self.scope(&item);
        if item.work.work_id.starts_with("kikoeru:") != scope.is_some() {
            return None;
        }
        let core = core.clone();
        tokio::task::spawn_blocking(move || {
            let db = if let Some(deferred) = if_busy {
                match core.db.try_lock() {
                    Ok(db) => db,
                    Err(std::sync::TryLockError::WouldBlock) => return Some(deferred),
                    Err(std::sync::TryLockError::Poisoned(_)) => return None,
                }
            } else {
                core.db.lock().ok()?
            };
            let scope = scope.as_deref();
            let path = core.media.native_path(&db, &item, scope, false)?;
            Some(f(&core, db, &item, scope, path))
        })
        .await
        .ok()
        .flatten()
    }

    pub async fn authorized(&self, core: &Arc<Core>) -> bool {
        self.access(core, None, |_, _, _, _, _| ()).await.is_some()
    }

    pub async fn prepare(&self, core: &Arc<Core>) -> Option<Prepared> {
        self.access(core, None, move |core, db, track, scope, path| {
            let audio = track.kind == MediaKind::Audio;
            let mut artwork = if audio {
                core.media.native_path(&db, track, scope, true)
            } else {
                None
            };
            let path = Value::String(path);
            let (position, duration) =
                library::playback::native_position(core, &db, &path).unwrap_or_default();
            // Keep the queue and checkpoint keyed by the authorized remote
            // URL. Only this decoder's bytes may come from a downloaded copy.
            let info = audio.then(|| track.media());
            let copy = scope.zip(info.as_ref()).and_then(|(scope, info)| {
                library::offline::playback_file(&db, scope, &track.work.work_id, info)
            });
            // Keep this one blocking job, but never hold the catalog lock for
            // filesystem checks (especially on NAS) or route registration.
            drop(db);
            let copy = copy.filter(crate::media::offline::usable);
            let path = path.as_str()?;
            if scope.is_none() {
                if !library::is_bound_path(Path::new(path)) {
                    return None;
                }
                artwork = artwork.filter(|p| library::is_bound_path(Path::new(p)));
            }
            // Register only routes that the native decoder will actually use.
            // Video handoff still checks grants and restores the saved clock.
            let mut routes =
                Vec::with_capacity(usize::from(audio) + usize::from(artwork.is_some()));
            let mut handle = |durable: &str, scope: Option<&str>, info: Option<&Value>| {
                let (url, route) =
                    core.native_route(durable, scope, info.is_some(), info.unwrap_or(&Value::Null));
                routes.push(route);
                url
            };
            Some(Prepared {
                url: info.as_ref().map(|info| match &copy {
                    Some(file) => handle(&file.path, None, Some(info)),
                    None => handle(path, scope, Some(info)),
                }),
                offline: copy.is_some()
                    || (audio
                        && scope.is_none()
                        && track.work.work_id.starts_with("local:offline:")),
                artwork: artwork.as_ref().map(|path| handle(path, scope, None)),
                position,
                duration: duration.filter(|t| *t > 0),
                routes,
            })
        })
        .await?
    }

    /// Recheck the account and save under the same DB lock. A background skip
    /// into a new work can precede playback:rememberWork, so retain the position
    /// keyed by its authorized durable URL until the UI indexes that work.
    pub async fn checkpoint(
        &self,
        core: &Arc<Core>,
        position: u64,
        duration: Option<u64>,
        periodic: bool,
    ) -> Option<Checkpoint> {
        self.access(
            core,
            periodic.then_some(Checkpoint::Deferred),
            move |core, db, item, _, path| match library::playback::save_native(
                core, &db, item, path, position, duration,
            ) {
                Ok(progress) => Checkpoint::Saved(progress),
                Err(_) => Checkpoint::Deferred,
            },
        )
        .await
    }
}

pub(super) enum Checkpoint {
    Saved(Option<f64>),
    Deferred,
}

pub(super) struct Prepared {
    pub url: Option<String>,
    pub offline: bool,
    pub artwork: Option<String>,
    pub position: u64,
    pub duration: Option<u64>,
    pub routes: Vec<crate::media::NativeRoute>,
}

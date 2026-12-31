use super::*;

const INVALID: &str = "播放队列变更无效。";
const MAX_CHANGED: usize = 64;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Splice {
    at: usize,
    remove: usize,
    insert: Vec<Track>,
}

impl Queue {
    /// Every change targets the original revision. Validate all rows before
    /// writing any of them. Only edits that supply new media need a grant
    /// check; a move, permutation or mode change never waits for the catalog.
    pub async fn edit(&mut self, core: &Arc<Core>, mut input: Value) -> Result<bool, String> {
        let repeat = Repeat::deserialize(&input["repeatMode"]).map_err(|_| INVALID)?;
        let fields = input.as_object_mut().ok_or(INVALID)?;
        for key in ["op", "revision", "baseRevision", "repeatMode"] {
            fields.remove(key);
        }
        if fields.len() > 1 {
            return Err(INVALID.into());
        }
        let mut recheck = false;
        if let Some(order) = fields.get("order") {
            self.permute(order)?;
        } else if let Some(rows) = fields.get("retain") {
            self.retain_rows(rows)?;
            recheck = true;
        } else if let Some(value) = fields.remove("move") {
            let [from, to] = serde_json::from_value(value).map_err(|_| INVALID)?;
            self.move_row(from, to)?;
        } else if let Some(value) = fields.remove("splice") {
            if !value["insert"]
                .as_array()
                .is_some_and(|a| a.len() <= MAX_CHANGED)
            {
                return Err(INVALID.into());
            }
            let change: Splice = serde_json::from_value(value).map_err(|_| INVALID)?;
            recheck = !change.insert.is_empty();
            self.splice(core, change).await?;
        } else if let Some(value) = fields.remove("refresh") {
            if !value
                .as_array()
                .is_some_and(|a| (1..=MAX_CHANGED).contains(&a.len()))
            {
                return Err(INVALID.into());
            }
            let mut updates: Vec<(usize, Track)> =
                serde_json::from_value(value).map_err(|_| INVALID)?;
            let mut previous = None;
            for (index, track) in &updates {
                if previous.is_some_and(|i| i >= *index)
                    || !self
                        .tracks
                        .get(*index)
                        .is_some_and(|old| old.same_track(track))
                {
                    return Err(INVALID.into());
                }
                previous = Some(*index);
            }
            self.validate_rows(core, updates.iter_mut().map(|(_, track)| track))?;
            for (index, track) in updates {
                self.tracks[index] = Arc::new(track);
            }
            recheck = true;
        } else if !fields.is_empty() {
            return Err(INVALID.into());
        }
        self.repeat_mode = repeat;
        Ok(recheck)
    }

    // A reconnect can discover several gaps at once. Keep the original
    // grants and exact decoder row, even if playback advanced in the interim.
    fn retain_rows(&mut self, rows: &Value) -> Result<(), String> {
        let rows = rows
            .as_array()
            .filter(|rows| rows.len() < self.tracks.len())
            .ok_or(INVALID)?;
        let mut tracks = Vec::with_capacity(rows.len());
        let mut previous = None;
        let mut current = None;
        for row in rows {
            let index = row
                .as_u64()
                .filter(|&i| i < self.tracks.len() as u64)
                .ok_or(INVALID)? as u32;
            if previous.is_some_and(|last| index <= last) {
                return Err(INVALID.into());
            }
            if index == self.index {
                current = Some(tracks.len() as u32);
            }
            previous = Some(index);
            tracks.push(Arc::clone(&self.tracks[index as usize]));
        }
        self.index = current.ok_or(INVALID)?;
        self.tracks = tracks;
        Ok(())
    }

    fn move_row(&mut self, from: usize, to: usize) -> Result<(), String> {
        if from == to || from.max(to) >= self.tracks.len() {
            return Err(INVALID.into());
        }
        let current = self.index as usize;
        if from < to {
            self.tracks[from..=to].rotate_left(1);
            if (from + 1..=to).contains(&current) {
                self.index -= 1;
            }
        } else {
            self.tracks[to..=from].rotate_right(1);
            if (to..from).contains(&current) {
                self.index += 1;
            }
        }
        if current == from {
            self.index = to as u32;
        }
        Ok(())
    }

    async fn splice(&mut self, core: &Arc<Core>, change: Splice) -> Result<(), String> {
        let Splice {
            at,
            remove,
            mut insert,
        } = change;
        let len = self.tracks.len();
        let current = self.index as usize;
        // An edit cannot replace the item the decoder actually reached while
        // the WebView was suspended, even if its filename occurs twice.
        if at > len
            || remove > len - at
            || (at..at + remove).contains(&current)
            || (remove == 0) == insert.is_empty()
            || len + insert.len() > MAX_TRACKS
        {
            return Err(INVALID.into());
        }
        self.validate_rows(core, insert.iter_mut())?;
        if insert.iter().any(|t| t.root().is_some()) {
            // A newly queued source gets its current grants. Preserve the
            // original account (including missing grants) for existing roots.
            self.scopes = Self::bound_scopes(core, Some(self)).await;
        }
        if current >= at {
            self.index = (current - remove + insert.len()) as u32;
        }
        if len + insert.len() > self.tracks.capacity() {
            // Avoid doubling a long queue to append a single row.
            let spare = (len / 8).clamp(8, 1024);
            self.tracks
                .reserve_exact((insert.len() + spare).min(MAX_TRACKS - len));
        }
        self.tracks
            .splice(at..at + remove, insert.into_iter().map(Arc::new));
        if self.tracks.capacity() > self.tracks.len().max(256) * 2 {
            self.tracks.shrink_to_fit();
        }
        Ok(())
    }

    fn validate_rows<'a>(
        &self,
        core: &Core,
        rows: impl Iterator<Item = &'a mut Track>,
    ) -> Result<(), String> {
        // Scan the old queue once for this (at most 64 row) edit. An entry
        // may share the ID but have different metadata or an updated cover.
        let rows: Vec<_> = rows.collect();
        let mut candidates = HashMap::new();
        for track in &rows {
            if !track.valid(core) {
                return Err(INVALID.into());
            }
            candidates
                .entry(Arc::clone(&track.work))
                .or_insert_with(|| Arc::clone(&track.work));
        }
        if candidates.len() == 1 {
            let (work, owner) = candidates.iter_mut().next().unwrap();
            if let Some(old) = self.tracks.iter().find(|old| &old.work == work) {
                *owner = Arc::clone(&old.work);
            }
        } else if !candidates.is_empty() {
            let mut last = None;
            for old in &self.tracks {
                let ptr = Arc::as_ptr(&old.work);
                if last == Some(ptr) {
                    continue;
                }
                last = Some(ptr);
                if let Some(owner) = candidates.get_mut(&old.work) {
                    *owner = Arc::clone(&old.work);
                }
            }
        }
        for track in rows {
            track.work = Arc::clone(&candidates[&track.work]);
        }
        Ok(())
    }
}

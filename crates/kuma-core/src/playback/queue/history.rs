//! The native actor owns queue order and the playhead while the UI is asleep.
//! Only structural edits serialize order. Never persist a mixed/temporary queue.
use super::*;
use crate::queue_history::{self, Head, Layout};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::playback) enum History {
    Selection,
    FileTree,
    Natural,
    Manual,
    Shuffled { manual: Option<Vec<String>> },
    Cursor,
}

impl History {
    pub(in crate::playback) fn take(input: &mut Value) -> Result<Option<Self>, String> {
        input
            .as_object_mut()
            .and_then(|obj| obj.remove("history"))
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| "播放队列记录参数无效。".into())
    }
}

impl Track {
    fn history_key(&self) -> String {
        format!("{}:{}:{}", self.occurrence, self.kind(), self.relative_path)
    }
}

impl Queue {
    // A valid URL is not proof the decoder could play it. Keep the previous
    // resume point through failed loads, skips, pauses and decoder handoffs.
    pub(in crate::playback) async fn confirm_start(&mut self, core: &Arc<Core>) {
        if self.started {
            return;
        }
        self.started = true;
        let mode = self
            .pending_history
            .take()
            .or(self.persistent.then_some(History::Cursor));
        self.remember(core, mode).await;
    }

    pub(in crate::playback) async fn remember(&mut self, core: &Arc<Core>, mode: Option<History>) {
        let Some(mode) = mode else { return };
        if matches!(mode, History::Selection | History::FileTree) {
            self.from_file_tree = matches!(mode, History::FileTree);
            self.temporary = true;
            self.pending_history = None;
            self.persistent = false;
            return;
        }
        let cursor = matches!(mode, History::Cursor);
        if cursor && !self.persistent {
            return;
        }
        self.from_file_tree = false;
        let Some(item) = self.tracks.get(self.index as usize) else {
            return;
        };
        let work = item.work.work_id.clone();
        if !cursor && self.tracks.iter().any(|row| row.work.work_id != work) {
            self.temporary = true;
            self.pending_history = None;
            self.persistent = false;
            return;
        }
        self.temporary = false;
        if !self.started {
            // A repeat-only edit cannot supersede a pending layout.
            if !cursor {
                self.pending_history = Some(mode);
            }
            return;
        }
        let scope = self.scope(item).unwrap_or_default();
        let track = item.history_key();
        let repeat = self.repeat_mode;
        // Hold row handles only for a structural edit, off the async worker.
        let rows =
            matches!(mode, History::Manual | History::Shuffled { .. }).then(|| self.tracks.clone());
        let core = core.clone();
        let saved = tokio::task::spawn_blocking(move || {
            let order = rows
                .map(|items| queue_history::encode(items.iter().map(|t| t.history_key())))
                .transpose()?;
            let layout = match mode {
                History::Cursor => None,
                History::Manual => Some(Layout {
                    manual: order,
                    shuffled: None,
                }),
                History::Shuffled { manual } => Some(Layout {
                    manual: manual.map(queue_history::encode).transpose()?,
                    shuffled: order,
                }),
                History::Natural => Some(Layout {
                    manual: None,
                    shuffled: None,
                }),
                History::Selection | History::FileTree => unreachable!(),
            };
            queue_history::write(
                &core,
                Head {
                    work: &work,
                    scope: &scope,
                    track: &track,
                    repeat,
                },
                layout,
                false,
            )
        })
        .await;
        // Failed order writes must not cause cursor updates to be applied
        // against the preceding layout. Playback itself remains available.
        self.persistent = matches!(saved, Ok(Ok(true))) || cursor;
    }
}

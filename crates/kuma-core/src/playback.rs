//! Stateful transport for a single native player. Hosts serialize commands
//! and callbacks on one worker. Only that worker sees decoder URLs. Natural
//! advancement, authorization and checkpoints do not need a live WebView.
mod events;
mod queue;
#[cfg(test)]
mod tests;

use crate::{playback_plan::Plan, Core};
pub use events::DecoderEvent;
use queue::Queue;
pub(crate) use queue::Track;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

const MAX_SAFE: u64 = (1_u64 << 53) - 1;
const INVALID: &str = "播放控制参数无效。";

#[derive(Default, Debug)]
pub struct Transition {
    /// Private host-only messages, in delivery order. Never emit to the UI.
    pub commands: Vec<Value>,
    pub state: Option<Value>,
    /// Loading the same item again after a network failure, including a
    /// listener-initiated retry. Never infer this from a different track's ID.
    pub network_retry: bool,
}

#[derive(Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    #[default]
    Stopped,
    Loading,
    Waiting,
    Playing,
    Paused,
    Ended,
    Error,
    Web,
}

/// Fields common to a decoder tick and a transport transition. An ordinary
/// foreground tick goes straight to the host serializer with no JSON map.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSample {
    revision: u64,
    id: u64,
    serial: u64,
    index: u32,
    queue_length: usize,
    phase: Phase,
    autoplay: bool,
    position_ms: u64,
    duration_ms: Option<u64>,
    volume: f64,
    can_next: bool,
    can_previous: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    offline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    buffered_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sequence: Option<u64>,
}

impl PlaybackSample {
    pub fn numbered(mut self, sequence: u64) -> Self {
        self.sequence = Some(sequence);
        self
    }

    pub fn into_value(self) -> Value {
        // All floating point inputs have been checked by the transport.
        serde_json::to_value(self).expect("serializable playback sample")
    }
}

pub enum DecoderUpdate {
    Sample(PlaybackSample),
    Transition(Transition),
}

#[derive(Default)]
struct Clock {
    position: u64,
    // A failed first prepare has no clock yet. Keep the intent to read the
    // checkpoint through retries, distinct from an explicit seek to zero.
    pending_saved_position: bool,
    duration: Option<u64>,
    offline: bool,
    buffered: Option<u64>,
    stable_from: u64,
    last_saved: u64,
    saved_duration: Option<u64>,
    save_at: u64,
    seeking: Option<u64>,
    restoring: bool,
}

struct Warm(tokio::task::JoinHandle<()>);

impl Drop for Warm {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Default)]
pub struct Engine {
    queue: Queue,
    revision: u64, // WebView queue edits, retained as a high-water mark on stop
    id: u64,       // unique per decoder load, including retries
    serial: u64,   // global across all commands and items
    load_serial: u64,
    remote_serial: u64,
    transport_serial: u64,
    active: bool,
    phase: Phase,
    autoplay: bool,
    interrupted: bool,
    volume: Option<f64>,
    code: Option<&'static str>,
    retried: bool,
    // A refreshed manifest can rotate the active URL while the old decoder
    // is still playing. Rebind only on resume or replay, not on the edit.
    refresh_on_resume: bool,
    clock: Clock,
    routes: Vec<crate::media::NativeRoute>,
    // The host may reuse one decoded lock-screen thumbnail, never its
    // retired URL. The shared work identity does not prolong its lifetime.
    artwork_owner: std::sync::Weak<queue::Work>,
    artwork_group: u64,
    warm: Option<Warm>,
    // A one-shot sleep action, independent of the saved queue/repeat mode.
    track_timer: Option<u64>,
    progress: Option<(String, f64)>,
}

#[derive(Clone, Copy)]
enum Start {
    Saved,
    Beginning,
    Resume,
}

/// The last field is the occurrence in the original directory, independent
/// of queue edits. Borrow strings for reconnect and never include URLs.
pub type CatalogRow<'a> = (&'a str, &'a str, &'a str, Option<&'a str>, u32);

impl Engine {
    pub fn track_timer(&self) -> Option<u64> {
        self.track_timer
    }

    pub fn set_track_timer(&mut self, id: Option<u64>) -> Result<(), String> {
        if id.is_some() {
            if self.queue.current().is_none() {
                return Err("请先选择要播放的音轨。".into());
            }
            // Dropping Warm aborts prefetch even if the next clock tick is delayed.
            self.warm = None;
        }
        self.track_timer = id;
        Ok(())
    }

    /// A route loss applies to the session even when a network failure has
    /// already detached the decoder. The WebView handles its own media.
    pub async fn headphones_removed(&mut self, core: &Arc<Core>) -> Result<Transition, String> {
        let mut out = Transition::default();
        self.progress = None;
        // Swift usually paused first. Don't mistake its acknowledgement for
        // an interruption that a delayed Playing event could resume.
        self.interrupted = false;
        if !self.autoplay {
            return Ok(out);
        }
        if self.active {
            // A retry or track change may have overtaken the Swift pause.
            self.control(core, &mut out, "pause", &Value::Null).await?;
            self.remote_serial = self.transport_serial;
        } else if self.code == Some("network") {
            // Retain the failure and checkpoint for an explicit retry.
            self.autoplay = false;
        } else {
            return Ok(out);
        }
        out.state = Some(self.state(false));
        Ok(out)
    }

    /// Only for a reconnecting view. Regular time events stay constant-size.
    pub fn catalog(&self) -> Vec<CatalogRow<'_>> {
        self.catalog_rows().collect()
    }

    /// Avoid materializing a second, full-sized tuple vector while rebuilding
    /// a WebView around a running session.
    pub fn catalog_value(&self) -> Value {
        Value::Array(self.catalog_rows().map(|row| json!(row)).collect())
    }

    fn catalog_rows(&self) -> impl ExactSizeIterator<Item = CatalogRow<'_>> {
        self.queue.tracks.iter().map(|t| {
            (
                t.work.work_id.as_str(),
                t.relative_path.as_ref(),
                t.kind(),
                t.media_id.as_deref(),
                t.occurrence,
            )
        })
    }

    fn sample(&self) -> PlaybackSample {
        let plan = self.queue.plan();
        PlaybackSample {
            revision: self.revision,
            id: self.id,
            serial: self.serial,
            index: self.queue.index,
            queue_length: self.queue.tracks.len(),
            phase: self.phase,
            autoplay: self.autoplay,
            position_ms: self.clock.position,
            duration_ms: self.clock.duration,
            volume: self.volume.unwrap_or(1.),
            can_next: plan.next.is_some(),
            can_previous: plan.previous.is_some(),
            // Keep decoder read-ahead for scheduling the next track, but
            // never display a network buffer for a complete local file.
            offline: self.clock.offline.then_some(true),
            buffered_ms: self.clock.buffered.filter(|_| !self.clock.offline),
            sequence: None,
        }
    }

    fn state(&self, snapshot: bool) -> Value {
        let mut value = self.sample().into_value();
        if let Some(code) = self.code {
            value["code"] = json!(code);
        }
        if let Some((work, fraction)) = &self.progress {
            value["progressWorkId"] = json!(work);
            value["progress"] = json!(fraction);
        }
        if snapshot {
            value["repeatMode"] = json!(self.queue.repeat_mode);
            if self.phase == Phase::Paused && self.active && self.queue.started {
                value["pausedAfterStart"] = Value::Bool(true);
            }
            if self.queue.temporary {
                value["temporary"] = Value::Bool(true);
                if self.queue.from_file_tree {
                    value["fromFileTree"] = Value::Bool(true);
                }
            }
            if let Some(index) = self.queue.one_off_index {
                value["oneOffIndex"] = json!(index);
            }
            if let Some(track) = self.queue.current() {
                value["workId"] = json!(track.work.work_id);
                value["relativePath"] = json!(track.relative_path);
            }
        }
        value
    }

    /// The bridge parses the native wire event directly into a small owned
    /// message. Hidden samples still run the full clock and authorization
    /// logic. Never suppress a terminal transition or a system control.
    pub async fn ingest_decoder(
        &mut self,
        core: &Arc<Core>,
        payload: &DecoderEvent,
        may_prefetch: bool,
        hidden: bool,
    ) -> Result<DecoderUpdate, String> {
        self.progress = None;
        let mut out = Transition::default();
        let control = payload.is_control(self.autoplay);
        if self.event(core, &mut out, payload, may_prefetch).await? {
            if payload.is_time() && out.commands.is_empty() && self.code.is_none() {
                if hidden {
                    return Ok(DecoderUpdate::Transition(out));
                }
                if self.progress.is_none() {
                    return Ok(DecoderUpdate::Sample(self.sample()));
                }
            }
            let mut state = self.state(false);
            // Distinguish a lock-screen command from autonomous advancement.
            // Ordinary clock samples and snapshots keep their original shape.
            if control {
                state["remoteControl"] = Value::Bool(true);
            }
            out.state = Some(state);
        }
        Ok(DecoderUpdate::Transition(out))
    }

    /// Value-based consumers keep the exact state contract. Native hosts
    /// can use ingest_decoder to serialize frequent samples directly.
    pub async fn apply_decoder(
        &mut self,
        core: &Arc<Core>,
        payload: &DecoderEvent,
        may_prefetch: bool,
        hidden: bool,
    ) -> Result<Transition, String> {
        match self
            .ingest_decoder(core, payload, may_prefetch, hidden)
            .await?
        {
            DecoderUpdate::Sample(sample) => Ok(Transition {
                state: Some(sample.into_value()),
                ..Transition::default()
            }),
            DecoderUpdate::Transition(out) => Ok(out),
        }
    }

    /// For hosts that already parsed their callbacks as JSON values.
    pub async fn apply_background_tick(
        &mut self,
        core: &Arc<Core>,
        payload: &Value,
        may_prefetch: bool,
    ) -> Result<Transition, String> {
        let event = DecoderEvent::deserialize(payload).map_err(|_| INVALID)?;
        if !event.is_time() {
            return Err(INVALID.into());
        }
        self.apply_decoder(core, &event, may_prefetch, true).await
    }

    /// Platform callbacks are private. The host must never expose "event" to
    /// renderer IPC. A stale revision or decoder callback is a quiet no-op.
    pub async fn apply(
        &mut self,
        core: &Arc<Core>,
        mut request: Value,
        may_prefetch: bool,
    ) -> Result<Transition, String> {
        let op = request["op"].as_str().ok_or(INVALID)?;
        let mut out = Transition::default();
        self.progress = None;
        match op {
            "snapshot" => {
                out.state = Some(self.state(true));
                return Ok(out);
            }
            "revalidate" => {
                self.cancel_warm(core);
                if !self.active || self.queue.authorized(core).await {
                    return Ok(out);
                }
                self.fail(core, &mut out, "permission");
            }
            "event" => {
                let event = DecoderEvent::deserialize(&request["payload"]).map_err(|_| INVALID)?;
                return self.apply_decoder(core, &event, may_prefetch, false).await;
            }
            "edit" => {
                let revision = revision(&request)?;
                if revision <= self.revision || self.queue.current().is_none() {
                    return Ok(out);
                }
                let base = request["baseRevision"]
                    .as_u64()
                    .filter(|r| *r <= MAX_SAFE)
                    .ok_or(INVALID)?;
                if base != self.revision {
                    return Ok(out);
                }
                let history = queue::History::take(&mut request)?;
                let before = self.queue.plan();
                let old = request
                    .get("refresh")
                    .and_then(|_| self.queue.tracks.get(self.queue.index as usize))
                    .cloned();
                let recheck = self.queue.edit(core, request).await?;
                self.refresh_on_resume |= old
                    .as_deref()
                    .zip(self.queue.current())
                    .is_some_and(|(old, new)| old.url != new.url);
                self.revision = revision;
                self.cancel_warm(core);
                // A recoverable stream failure releases the decoder, not its
                // queue. Validate the current grant locally before saving edits.
                let offline = self.code == Some("network");
                if (offline || (recheck && self.active)) && !self.queue.authorized(core).await {
                    self.fail(core, &mut out, "permission");
                } else {
                    self.sync_controls(&mut out, before);
                }
                self.queue.remember(core, history).await;
            }
            "set" | "update" => {
                let revision = revision(&request)?;
                let update = op == "update";
                if revision <= self.revision || (update && self.queue.current().is_none()) {
                    return Ok(out);
                }
                let autoplay = if update {
                    self.autoplay
                } else {
                    request["autoplay"].as_bool().ok_or(INVALID)?
                };
                let volume = if update {
                    self.volume
                } else {
                    Some(volume(&request)?)
                };
                let history = queue::History::take(&mut request)?;
                let mut queue = Queue::parse(core, request, update.then_some(&self.queue))?;
                queue.bind(core, update.then_some(&self.queue)).await;
                if update {
                    queue.started = self.queue.started;
                    if history.is_none() {
                        queue.retain_history(&mut self.queue);
                    }
                }
                self.cancel_warm(core);
                let plan = self.queue.plan();
                if !update {
                    self.save(core).await;
                }
                self.revision = revision;
                self.volume = volume;
                if update && self.active {
                    self.refresh_on_resume |= self
                        .queue
                        .current()
                        .zip(queue.current())
                        .is_some_and(|(old, new)| old.url != new.url);
                }
                self.queue = queue;
                if !update {
                    self.track_timer = None;
                    self.load(core, &mut out, Start::Saved, autoplay).await;
                } else if self.active || self.code == Some("network") {
                    if !self.queue.authorized(core).await {
                        self.fail(core, &mut out, "permission");
                    } else {
                        self.sync_controls(&mut out, plan);
                    }
                }
                self.queue.remember(core, history).await;
            }
            _ => {
                if (op != "stop" || request.get("revision").is_some())
                    && revision(&request)? != self.revision
                {
                    return Ok(out);
                }
                if self.queue.current().is_none() {
                    return Ok(out);
                }
                if op == "recover"
                    && !(self.phase == Phase::Error
                        && self.code == Some("network")
                        && self.autoplay)
                {
                    // A route notification while already playing or paused
                    // is not a new playback attempt or diagnostic event.
                    return Ok(out);
                }
                let before = self.transport_serial;
                self.control(core, &mut out, op, &request).await?;
                if self.transport_serial != before {
                    // A user gesture in the app supersedes older remote keys.
                    self.remote_serial = self.transport_serial;
                }
            }
        }
        out.state = Some(self.state(false));
        Ok(out)
    }

    fn sync_controls(&mut self, out: &mut Transition, before: Plan) {
        let after = self.queue.plan();
        let can_next = after.next.is_some();
        let can_previous = after.previous.is_some();
        if self.active
            && (can_next != before.next.is_some() || can_previous != before.previous.is_some())
        {
            self.send(
                out,
                json!({"op":"controls","canNext":can_next,"canPrevious":can_previous}),
            );
        }
    }

    fn send(&mut self, out: &mut Transition, mut command: Value) {
        self.serial += 1;
        // A volume change or a queue edit must not discard an in-flight
        // completion. Transport mutations invalidate old clock samples.
        if !matches!(command["op"].as_str(), Some("volume" | "controls")) {
            self.transport_serial = self.serial;
        }
        command["id"] = json!(self.id);
        command["serial"] = json!(self.serial);
        out.commands.push(command);
    }

    fn cancel_warm(&mut self, core: &Core) {
        if let Some(warm) = self.warm.take() {
            drop(warm);
            core.cancel_prefetch();
        }
        self.clock.stable_from = self.clock.position;
    }

    fn release(&mut self, core: &Core, out: &mut Transition) {
        self.cancel_warm(core);
        self.refresh_on_resume = false;
        self.routes = Vec::new();
        self.artwork_owner = std::sync::Weak::new();
        self.artwork_group = 0;
        if self.active {
            self.send(out, json!({"op":"stop"}));
            self.active = false;
        }
        self.interrupted = false;
        self.clock.offline = false;
        self.clock.buffered = None;
    }

    fn fail(&mut self, core: &Core, out: &mut Transition, code: &'static str) {
        self.release(core, out);
        self.phase = if matches!(code, "unsupported" | "decode") {
            Phase::Web
        } else {
            Phase::Error
        };
        self.code = Some(code);
        // Offline edits recheck the current grant. For all other failures,
        // stage the layout until a new decoder confirms an authorized start.
        if code != "network" {
            self.queue.started = false;
        }
        if code == "permission" {
            self.autoplay = false;
        }
    }

    /// Returns false only on a revoked grant. A transient disk error must not
    /// stop playback, and a decoder that never started must not erase progress.
    async fn save(&mut self, core: &Arc<Core>) -> bool {
        self.checkpoint(core, false).await
    }

    async fn checkpoint(&mut self, core: &Arc<Core>, periodic: bool) -> bool {
        let clock = &mut self.clock;
        if !self.active
            || (clock.last_saved == clock.position
                && (clock.position == 0 || clock.duration == clock.saved_duration))
        {
            return true;
        }
        let Some(result) = self
            .queue
            .checkpoint(core, clock.position, clock.duration, periodic)
            .await
        else {
            return false;
        };
        if let queue::Checkpoint::Saved(fraction) = result {
            clock.last_saved = clock.position;
            clock.saved_duration = clock.duration;
            clock.save_at = clock.position + 5000;
            if let Some(progress) = fraction {
                self.progress = self
                    .queue
                    .current()
                    .map(|t| (t.work.work_id.clone(), progress));
            }
        } else {
            // A catalog scan may own the database. Keep servicing transport
            // commands and retry once a second, not on every clock sample.
            clock.save_at = clock.position + 1000;
        }
        true
    }

    async fn load(&mut self, core: &Arc<Core>, out: &mut Transition, start: Start, autoplay: bool) {
        self.cancel_warm(core);
        let resource = self.queue.prepare(core).await;
        self.load_prepared(core, out, start, autoplay, resource);
    }

    fn load_prepared(
        &mut self,
        core: &Core,
        out: &mut Transition,
        start: Start,
        autoplay: bool,
        resource: Option<queue::Prepared>,
    ) {
        self.refresh_on_resume = false;
        self.interrupted = false;
        self.autoplay = autoplay;
        self.code = None;
        if !matches!(start, Start::Resume) {
            self.queue.started = false;
            self.retried = false;
            self.clock = Clock {
                pending_saved_position: matches!(start, Start::Saved),
                ..Default::default()
            };
        }
        let Some(resource) = resource else {
            self.fail(core, out, "permission");
            return;
        };
        let duration = self.clock.duration.or(resource.duration);
        let position = if self.clock.pending_saved_position
            && duration.is_none_or(|d| resource.position < d)
        {
            resource.position
        } else {
            self.clock.position
        };
        self.clock = Clock {
            position,
            duration,
            offline: resource.offline,
            stable_from: position,
            last_saved: position,
            saved_duration: duration,
            save_at: position + 5000,
            restoring: position > 0,
            ..Default::default()
        };
        let track = self.queue.current().expect("prepared track");
        let Some(url) = resource.url else {
            self.release(core, out);
            self.phase = Phase::Web;
            return;
        };
        let plan = self.queue.plan();
        self.id += 1;
        // Only group items whose artwork was freshly authorized. New
        // sessions and changed work metadata start a new group.
        if resource.artwork.is_none() {
            self.artwork_group = 0;
            self.artwork_owner = std::sync::Weak::new();
        } else {
            let owner = Arc::downgrade(&track.work);
            if !self.artwork_owner.ptr_eq(&owner) {
                self.artwork_group = self.id;
                self.artwork_owner = owner;
            }
        }
        self.load_serial = self.serial + 1;
        self.remote_serial = self.load_serial;
        self.routes = resource.routes;
        self.active = true;
        self.phase = if autoplay {
            Phase::Loading
        } else {
            Phase::Paused
        };
        self.send(
            out,
            json!({
                "op":"load","url":url,"positionMs":position,"autoplay":autoplay,
                "volume":self.volume.unwrap_or(1.),"title":track.title(),"artist":track.work.artist,
                "album":track.work.album,"artwork":resource.artwork,"artworkGroup":self.artwork_group,
                "canNext":plan.next.is_some(),
                "canPrevious":plan.previous.is_some(),
            }),
        );
    }

    async fn recover(&mut self, core: &Arc<Core>, out: &mut Transition) {
        out.network_retry = self.code == Some("network") || self.retried;
        // Verify the listener on the original port. Restarting the entire
        // gateway would invalidate every issued queue and cover capability.
        if core.start_media().await.is_err() {
            self.fail(core, out, "network");
            return;
        }
        self.load(core, out, Start::Resume, true).await;
    }

    fn seek(&mut self, core: &Core, out: &mut Transition, target: u64) {
        self.cancel_warm(core);
        let position = target.min(self.clock.duration.unwrap_or(MAX_SAFE));
        self.clock.position = position;
        self.clock.buffered = None;
        self.clock.stable_from = position;
        self.clock.restoring = false;
        self.phase = if self.autoplay {
            Phase::Waiting
        } else {
            Phase::Paused
        };
        self.send(out, json!({"op":"seek","positionMs":position}));
        self.clock.seeking = Some(self.serial);
    }

    fn restart(&mut self, core: &Core, out: &mut Transition) {
        self.autoplay = true;
        self.seek(core, out, 0);
        self.send(out, json!({"op":"play"}));
        self.remote_serial = self.serial;
    }

    async fn control(
        &mut self,
        core: &Arc<Core>,
        out: &mut Transition,
        op: &str,
        input: &Value,
    ) -> Result<(), String> {
        // Resolve toggles here rather than against lagging UI/lock-screen
        // snapshots. Consecutive presses are serialized by the host.
        let op = match op {
            "toggle" if self.autoplay && self.phase != Phase::Error => "pause",
            "toggle" => "play",
            other => other,
        };
        match op {
            "stop" => {
                self.track_timer = None;
                self.save(core).await;
                self.release(core, out);
                self.queue = Queue::default();
                self.clock = Clock::default();
                self.autoplay = false;
                self.phase = Phase::Stopped;
                self.code = None;
            }
            "select" | "next" | "previous" => {
                let plan = self.queue.plan();
                let index = match op {
                    "select" => Some(
                        input["index"]
                            .as_u64()
                            .filter(|i| *i < self.queue.tracks.len() as u64)
                            .ok_or(INVALID)? as u32,
                    ),
                    "next" => plan.next,
                    _ => plan.previous,
                };
                if let Some(index) = index {
                    self.track_timer = None;
                    self.save(core).await;
                    self.queue.index = index;
                    self.load(core, out, Start::Saved, true).await;
                }
            }
            "play" if self.phase != Phase::Web => {
                let start = if self.phase == Phase::Ended {
                    Start::Beginning
                } else {
                    Start::Resume
                };
                // A listener can reselect the current track immediately after
                // downloading it. Recheck the grant and copy without replacing
                // a working stream if the file has already disappeared.
                if self.active && !self.clock.offline && input["preferOffline"] == true {
                    let resource = self.queue.prepare(core).await;
                    if resource.as_ref().is_none_or(|item| item.offline) {
                        // A pause or skip may precede the first local tick.
                        // Persist the old decoder's unsaved position first.
                        if resource.is_some() && !self.save(core).await {
                            self.fail(core, out, "permission");
                            return Ok(());
                        }
                        self.cancel_warm(core);
                        self.retried = false;
                        self.load_prepared(core, out, start, true, resource);
                        return Ok(());
                    }
                }
                if !self.active {
                    self.retried = false;
                    self.recover(core, out).await;
                } else if !self.autoplay {
                    if self.refresh_on_resume {
                        self.retried = false;
                        self.load(core, out, start, true).await;
                    } else if !self.queue.authorized(core).await {
                        self.fail(core, out, "permission");
                    } else if self.phase == Phase::Ended {
                        self.restart(core, out);
                    } else {
                        self.autoplay = true;
                        self.interrupted = false;
                        self.phase = Phase::Waiting;
                        self.send(out, json!({"op":"play"}));
                    }
                }
            }
            "pause" if self.phase != Phase::Web => {
                self.autoplay = false;
                self.interrupted = false;
                self.cancel_warm(core);
                if self.phase != Phase::Ended {
                    self.phase = Phase::Paused;
                }
                if !self.save(core).await {
                    self.fail(core, out, "permission");
                } else if self.active && self.phase != Phase::Ended {
                    self.send(out, json!({"op":"pause"}));
                }
            }
            "seek" if self.active => {
                self.seek(core, out, millis(&input["positionMs"]).ok_or(INVALID)?)
            }
            "volume" => {
                let next = volume(input)?;
                self.volume = Some(next);
                if self.active {
                    self.send(out, json!({"op":"volume","volume":next}));
                }
            }
            "recover" => self.recover(core, out).await,
            "seek" | "play" | "pause" => {}
            _ => return Err(INVALID.into()),
        }
        Ok(())
    }
}

fn revision(v: &Value) -> Result<u64, String> {
    v["revision"]
        .as_u64()
        .filter(|r| *r <= MAX_SAFE)
        .ok_or_else(|| INVALID.into())
}

fn millis(v: &Value) -> Option<u64> {
    checked_millis(v.as_f64())
}

fn checked_millis(value: Option<f64>) -> Option<u64> {
    value
        .filter(|m| (0.0..=MAX_SAFE as f64).contains(m))
        .map(|m| m.round() as u64)
}

fn volume(v: &Value) -> Result<f64, String> {
    v["volume"]
        .as_f64()
        .filter(|n| (0.0..=1.0).contains(n))
        .ok_or_else(|| INVALID.into())
}

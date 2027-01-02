use super::*;
use crate::library;
use std::{fs, time::Duration};
use tempfile::{tempdir, TempDir};

struct Player {
    _tmp: TempDir,
    core: Arc<Core>,
    engine: Engine,
    tracks: Vec<Value>,
}

impl Player {
    async fn new() -> Self {
        let tmp = tempdir().unwrap();
        let core = Core::open(tmp.path().join("state")).unwrap();
        core.start_media().await.unwrap();
        let album = tmp.path().join("music");
        fs::create_dir(&album).unwrap();
        for name in ["01.wav", "02.mp3", "03.mp4", "cover.jpg"] {
            fs::write(album.join(name), name).unwrap();
        }
        library::allow_scan(&core, &album).unwrap();
        let scan = core
            .dispatch(
                "library:scan",
                json!({"rootPath":album, "workDirectoryDepth":0}),
            )
            .await
            .unwrap();
        let work = &scan["works"][0];
        let files = core
            .dispatch("library:workFiles", work["id"].clone())
            .await
            .unwrap();
        let tracks = files["mediaFiles"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|f| f["type"] != "image")
            .map(|f| track(f, work))
            .collect();
        Self {
            _tmp: tmp,
            core,
            engine: Engine::default(),
            tracks,
        }
    }

    async fn send(&mut self, mut request: Value) -> Transition {
        if request.get("revision").is_none()
            && !matches!(request["op"].as_str(), Some("stop" | "snapshot"))
        {
            request["revision"] = json!(self.engine.revision);
        }
        self.engine.apply(&self.core, request, true).await.unwrap()
    }

    fn event(&self, name: &str, position: u64) -> Value {
        json!({"op":"event","payload":{"id":self.engine.id, "serial":self.engine.serial,
            "event":name, "positionMs":position,"durationMs":10000,"bufferedMs":10000}})
    }

    async fn saved(&self, index: usize) -> Value {
        self.core
            .dispatch("playback:getState", self.tracks[index]["url"].clone())
            .await
            .unwrap()
    }

    async fn seed(&self, index: usize, position: u64) {
        self.core
            .dispatch(
                "playback:saveState",
                json!({"filePath":self.tracks[index]["url"],
            "positionMs":position,"durationMs":10000}),
            )
            .await
            .unwrap();
    }
}

fn track(file: &Value, work: &Value) -> Value {
    let mut row = json!({"workId":work["id"], "artwork":work["coverPath"], "title":file["relativePath"],
        "album":"作品","artist":"作者", "relativePath":file["relativePath"],
        "url":file["url"],"type":file["type"],"sizeBytes":file["sizeBytes"]});
    if let Some(id) = file.get("id") {
        row["mediaId"] = id.clone();
    }
    row
}

fn set(revision: u64, tracks: &[Value]) -> Value {
    json!({"op":"set","revision":revision,"tracks":tracks,"index":0,
        "repeatMode":"off","autoplay":true,"volume":0.75})
}

fn with_owner(track: &Value, index: usize) -> Value {
    let mut row = track.clone();
    for field in ["album", "artist", "artwork"] {
        row.as_object_mut().unwrap().remove(field);
    }
    row["workRef"] = json!(index);
    row
}

fn edit(base: u64, mut change: Value) -> Value {
    change["op"] = json!("edit");
    change["baseRevision"] = json!(base);
    change["revision"] = json!(base + 1);
    change["repeatMode"] = json!("off");
    change
}

fn state(t: &Transition) -> &Value {
    t.state.as_ref().unwrap()
}

#[tokio::test]
async fn track_timer_beats_background_repeat_and_advance_once() {
    for mode in ["off", "one", "all"] {
        let mut p = Player::new().await;
        let mut start = set(1, &p.tracks[..2]);
        start["repeatMode"] = json!(mode);
        p.send(start).await;
        p.engine.set_track_timer(Some(7)).unwrap();
        let stale = p.event("ended", 10000);
        p.send(json!({"op":"pause"})).await;
        p.send(json!({"op":"play"})).await;
        ignored(p.send(stale).await);
        assert_eq!(p.engine.track_timer(), Some(7));
        let end = DecoderEvent::deserialize(&p.event("ended", 9999)["payload"]).unwrap();
        let result = p
            .engine
            .apply_decoder(&p.core, &end, true, true)
            .await
            .unwrap();
        assert!(result.commands.is_empty());
        assert_eq!(state(&result)["phase"], "ended");
        assert_eq!(state(&result)["autoplay"], false);
        assert_eq!(state(&result)["index"], 0);
        assert_eq!(p.saved(0).await["positionMs"], 10000);
        assert_eq!(p.engine.track_timer(), None);
        assert_eq!(
            state(&p.send(json!({"op":"snapshot"})).await)["repeatMode"],
            mode
        );
        let replay = p.send(json!({"op":"play"})).await;
        assert_eq!(replay.commands[0]["op"], "seek");
        p.send(p.event("seeked", 0)).await;
        let next = p.send(p.event("ended", 10000)).await;
        assert_eq!(
            next.commands[0]["op"],
            if mode == "one" { "seek" } else { "load" }
        );
    }
}

#[tokio::test]
async fn track_timer_survives_queue_edits_but_not_skip_stop_or_cancel() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    let warm = tokio::spawn(std::future::pending::<()>());
    let pending = warm.abort_handle();
    p.engine.warm = Some(Warm(warm));
    p.engine.set_track_timer(Some(1)).unwrap();
    tokio::task::yield_now().await;
    assert!(
        pending.is_finished(),
        "do not wait for the next decoder tick"
    );
    p.send(edit(1, json!({}))).await;
    assert_eq!(p.engine.track_timer(), Some(1));
    let mut skip = p.event("remote", 100);
    skip["payload"]["action"] = json!("next");
    p.send(skip).await;
    assert_eq!(p.engine.track_timer(), None);
    p.engine.set_track_timer(Some(2)).unwrap();
    p.send(json!({"op":"stop"})).await;
    assert_eq!(p.engine.track_timer(), None);
    p.send(set(3, &p.tracks[..2])).await;
    p.engine.set_track_timer(Some(3)).unwrap();
    p.engine.set_track_timer(None).unwrap();
    let next = p.send(p.event("ended", 10000)).await;
    assert_eq!(state(&next)["index"], 1);
}

#[tokio::test]
async fn artwork_reuse_rechecks_permissions_and_retires_each_url() {
    let mut p = Player::new().await;
    let a = p.send(set(1, &p.tracks)).await;
    let first = &a.commands[0];
    assert_ne!(first["artworkGroup"], 0);
    let b = p.send(json!({"op":"next"})).await;
    let second = &b.commands[0];
    assert_eq!(first["artworkGroup"], second["artworkGroup"]);
    assert_ne!(first["artwork"], second["artwork"]);
    let old = p
        .core
        .http
        .get(first["artwork"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(old.status(), 404);
    p.send(json!({"op":"stop"})).await;
    let c = p.send(set(2, &p.tracks)).await;
    assert_ne!(first["artworkGroup"], c.commands[0]["artworkGroup"]);
    fs::remove_file(p._tmp.path().join("music/cover.jpg")).unwrap();
    let next = p.send(json!({"op":"next"})).await;
    assert!(next.commands[0]["artwork"].is_null());
    assert_eq!(next.commands[0]["artworkGroup"], 0);
    assert_eq!(p.engine.routes.len(), 1, "no route for a missing cover");
}

fn single(t: &Transition, expected: &str) -> Value {
    assert_eq!(t.commands.len(), 1, "{t:?}");
    assert_eq!(t.commands[0]["op"], expected);
    t.commands[0].clone()
}

fn ignored(t: Transition) {
    assert!(t.commands.is_empty() && t.state.is_none(), "{t:?}");
}

#[tokio::test]
async fn advances_and_checkpoints_while_the_view_is_suspended() {
    let mut p = Player::new().await;
    p.seed(0, 2000).await;
    p.seed(1, 1750).await;
    let request = set(1, &p.tracks[..2]);
    let first = p.send(request.clone()).await;
    let load = single(&first, "load");
    assert_eq!(load["positionMs"], 2000);
    assert_ne!(load["artwork"], p.tracks[0]["artwork"]);
    assert_ne!(load["url"], p.tracks[0]["url"]);
    for (field, filename) in [("url", "01.wav"), ("artwork", "cover.jpg")] {
        let bytes = p
            .core
            .http
            .get(load[field].as_str().unwrap())
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(bytes, filename);
    }
    assert_eq!(state(&first)["phase"], "loading");
    assert_eq!(state(&first)["queueLength"], 2);
    p.send(p.event("waiting", 2000)).await;
    let ready = p.send(p.event("ready", 0)).await;
    assert_eq!(state(&ready)["positionMs"], 2000);
    assert_eq!(
        state(&p.send(p.event("playing", 0)).await)["positionMs"],
        2000
    );
    p.send(p.event("playing", 2000)).await;
    p.send(p.event("time", 6999)).await;
    assert_eq!(p.saved(0).await["positionMs"], 2000);
    p.send(p.event("time", 7000)).await;
    assert_eq!(p.saved(0).await["positionMs"], 7000);
    let ended = p.event("ended", 9998);
    let advanced = p.send(ended.clone()).await;
    let second = single(&advanced, "load");
    for field in ["url", "artwork"] {
        let old = p
            .core
            .http
            .get(load[field].as_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(old.status(), 404);
    }
    assert_eq!(second["positionMs"], 1750);
    assert_eq!(second["id"], 2);
    assert_eq!(state(&advanced)["index"], 1);
    assert_eq!(p.saved(0).await["positionMs"], 10000);
    ignored(p.send(ended).await);
    let snapshot = p.send(json!({"op":"snapshot"})).await;
    assert_eq!(state(&snapshot)["relativePath"], "02.mp3");
    assert_eq!(state(&snapshot)["workId"], p.tracks[1]["workId"]);
    assert_eq!(state(&snapshot)["repeatMode"], "off");
    assert!(!state(&snapshot).to_string().contains("http"));
    assert_eq!(p.engine.catalog()[1].1, "02.mp3");

    // An edit sent for the old active item must preserve the background skip.
    let edited = p
        .send(json!({"op":"update","revision":2,"tracks":p.tracks[..2],
        "index":0,"repeatMode":"off"}))
        .await;
    assert!(edited.commands.is_empty());
    assert_eq!(state(&edited)["index"], 1);
    assert_eq!(state(&edited)["positionMs"], 1750);
    ignored(p.send(json!({"op":"stop","revision":1})).await);
    let end = p.send(p.event("ended", 10000)).await;
    assert!(end.commands.is_empty());
    assert_eq!(state(&end)["phase"], "ended");
    ignored(p.send(p.event("time", 0)).await);
    let again = p.send(json!({"op":"play"})).await;
    assert_eq!(again.commands[0]["op"], "seek");
    assert_eq!(again.commands[0]["positionMs"], 0);
    assert_eq!(again.commands[1]["op"], "play");
    let late = p.event("ended", 10000);
    let stop = p.send(json!({"op":"stop"})).await;
    single(&stop, "stop");
    assert_eq!(state(&stop)["phase"], "stopped");
    assert_eq!(state(&stop)["queueLength"], 0);
    assert_eq!(state(&stop)["revision"], 2);
    assert!(p.engine.catalog().is_empty());
    ignored(p.send(late).await);
    ignored(p.send(request).await);
}

#[tokio::test]
async fn detached_decoder_after_end_reloads_only_on_explicit_replay() {
    for folded in [false, true] {
        let mut p = Player::new().await;
        p.send(set(1, &p.tracks[..1])).await;
        p.send(p.event("ended", 10000)).await;
        // An iOS media services reset can reopen the ended item and fail.
        let mut error = p.event("error", 0)["payload"].take();
        error["code"] = json!("network");
        let mut failure = DecoderEvent::deserialize(error).unwrap();
        if folded {
            failure.merge_lost(DecoderEvent::deserialize(&p.event("ready", 0)["payload"]).unwrap());
        }
        ignored(
            p.engine
                .apply_decoder(&p.core, &failure, false, false)
                .await
                .unwrap(),
        );
        let snapshot = p.send(json!({"op":"snapshot"})).await;
        assert_eq!(state(&snapshot)["phase"], "ended");
        assert_eq!(state(&snapshot)["positionMs"], 10000);
        let replay = single(&p.send(json!({"op":"play"})).await, "load");
        assert_eq!(replay["id"], 2);
        assert_eq!(replay["positionMs"], 0);
    }
}

#[tokio::test]
async fn restored_position_cannot_exceed_the_new_decoder_duration() {
    let mut p = Player::new().await;
    p.seed(0, 8400).await;
    let initial = p.send(set(1, &p.tracks[..2])).await;
    assert_eq!(single(&initial, "load")["positionMs"], 8400);
    // A corrected timeline can end earlier than the stored resume point.
    for (event, position) in [("ready", 0), ("seeked", 5500), ("playing", 5500)] {
        let mut report = p.event(event, position);
        report["payload"]["durationMs"] = json!(5500);
        let result = p.send(report).await;
        assert_eq!(state(&result)["positionMs"], 5500);
        assert_eq!(state(&result)["durationMs"], 5500);
    }
    assert_eq!(p.saved(0).await["positionMs"], 5500);
}

#[tokio::test]
async fn rapid_remote_and_ui_toggles_are_ordered_even_if_decoder_replies_are_late() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    p.send(p.event("playing", 1200)).await;
    let mut key = p.event("remote", 1200);
    key["payload"]["action"] = json!("toggle");
    let paused = p.send(key.clone()).await;
    assert_eq!(single(&paused, "pause")["serial"], 2);
    let delayed_pause = p.event("paused", 1300);
    let playing = p.send(key.clone()).await;
    assert_eq!(single(&playing, "play")["serial"], 3);
    ignored(p.send(delayed_pause).await);
    let mut remote_seek = p.event("remote", 8200);
    remote_seek["payload"]["action"] = json!("seek");
    let first = p.send(remote_seek.clone()).await;
    assert_eq!(single(&first, "seek")["serial"], 4);
    let stale = p.event("seeked", 8200);
    remote_seek["payload"]["positionMs"] = json!(1800);
    let second = p.send(remote_seek).await;
    assert_eq!(single(&second, "seek")["serial"], 5);
    ignored(p.send(stale).await);
    let accepted = p.event("seeked", 1800);
    p.send(accepted.clone()).await;
    p.send(p.event("time", 2300)).await;
    ignored(p.send(accepted).await);
    assert_eq!(p.engine.clock.position, 2300);
    let mut invalid = p.event("paused", 2000);
    invalid["payload"]["serial"] = json!(p.engine.serial + 1);
    ignored(p.send(invalid).await);
    single(&p.send(json!({"op":"toggle"})).await, "pause");
    single(&p.send(json!({"op":"toggle"})).await, "play");
    ignored(p.send(key).await);
    assert!(p.engine.autoplay);
    assert_eq!(p.engine.clock.position, 2300);
}

#[tokio::test]
async fn web_video_handoff_stops_old_audio_and_next_resumes_the_correct_track() {
    let mut p = Player::new().await;
    p.seed(1, 2300).await;
    let tracks = vec![
        p.tracks[0].clone(),
        p.tracks[2].clone(),
        p.tracks[1].clone(),
    ];
    p.send(set(1, &tracks)).await;
    let end = p.event("ended", 10000);
    let handoff = p.send(end.clone()).await;
    assert_eq!(single(&handoff, "stop")["id"], 1);
    assert_eq!(state(&handoff)["phase"], "web");
    assert_eq!(state(&handoff)["index"], 1);
    assert!(p.engine.routes.is_empty());
    ignored(p.send(end.clone()).await);
    let resumed = p.send(json!({"op":"next"})).await;
    let command = single(&resumed, "load");
    assert_eq!(command["positionMs"], 2300);
    assert_eq!(command["id"], 2);
    assert_eq!(command["serial"], 3);
    assert_eq!(state(&resumed)["index"], 2);
    ignored(p.send(end).await);
    ignored(p.send(json!({"op":"recover"})).await);
    p.send(p.event("playing", 2700)).await;
    ignored(p.send(json!({"op":"recover"})).await);
    assert_eq!(p.engine.clock.position, 2700);
}

async fn retry_unavailable_track(index: usize, repeat_all: bool) -> (Player, Transition) {
    let mut p = Player::new().await;
    p.seed(index, 3200).await;
    let mut request = set(1, &[p.tracks[0].clone(), p.tracks[index].clone()]);
    if repeat_all {
        request["repeatMode"] = json!("all");
    }
    p.send(request).await;
    let path = p
        ._tmp
        .path()
        .join("music")
        .join(p.tracks[index]["relativePath"].as_str().unwrap());
    let offline = path.with_extension("offline");
    fs::rename(&path, &offline).unwrap();
    let denied = if repeat_all {
        p.send(p.event("ended", 10000)).await
    } else {
        p.send(json!({"op":"next"})).await
    };
    single(&denied, "stop");
    assert_eq!(state(&denied)["code"], "permission");
    assert_eq!(state(&denied)["index"], 1);
    let retry = p.send(json!({"op":"play"})).await;
    assert_eq!(state(&retry)["code"], "permission");
    assert!(retry.commands.is_empty());
    fs::rename(&offline, &path).unwrap();
    let resumed = p.send(json!({"op":"toggle"})).await;
    assert_eq!(state(&resumed)["autoplay"], true);
    assert_eq!(p.saved(index).await["positionMs"], 3200);
    (p, resumed)
}

#[tokio::test]
async fn retry_unavailable_audio_reads_saved_position_once_then_respects_seek_to_zero() {
    let (mut p, resumed) = retry_unavailable_track(1, false).await;
    assert_eq!(single(&resumed, "load")["positionMs"], 3200);
    // A deliberate seek followed by an error before its acknowledgment must
    // retain zero even though the last durable checkpoint is still nonzero.
    p.send(json!({"op":"seek","positionMs":0})).await;
    let mut failure = p.event("error", 0);
    failure["payload"]["code"] = json!("permission");
    single(&p.send(failure).await, "stop");
    assert_eq!(p.saved(1).await["positionMs"], 3200);
    let retry = p.send(json!({"op":"play"})).await;
    assert_eq!(single(&retry, "load")["positionMs"], 0);
}

#[tokio::test]
async fn retry_unavailable_video_hands_saved_position_to_web() {
    let (_, resumed) = retry_unavailable_track(2, false).await;
    assert!(resumed.commands.is_empty());
    assert_eq!(state(&resumed)["phase"], "web");
    assert_eq!(state(&resumed)["positionMs"], 3200);
}

#[tokio::test]
async fn retry_unavailable_repeat_all_advance_still_starts_at_zero() {
    let (_, resumed) = retry_unavailable_track(1, true).await;
    assert_eq!(single(&resumed, "load")["positionMs"], 0);
}

#[tokio::test]
async fn rapid_seek_remote_keys_and_system_interruptions_keep_the_latest_clock() {
    let mut p = Player::new().await;
    let mut initial = set(1, &p.tracks[..2]);
    initial["autoplay"] = json!(false);
    let paused = p.send(initial).await;
    assert_eq!(single(&paused, "load")["autoplay"], false);
    assert_eq!(state(&paused)["phase"], "paused");
    ignored(p.send(p.event("playing", 0)).await);
    p.send(json!({"op":"seek","positionMs":6000})).await;
    let late = p.event("seeked", 6000);
    let mut remote = p.event("remote", 2500);
    remote["payload"]["action"] = json!("seek");
    let seek = p.send(remote).await;
    assert_eq!(single(&seek, "seek")["positionMs"], 2500);
    ignored(p.send(late).await);
    ignored(p.send(p.event("time", 0)).await);
    let acknowledged = p.event("seeked", 2500);
    p.send(json!({"op":"play"})).await;
    p.send(json!({"op":"pause"})).await;
    let sought = p.send(acknowledged).await;
    assert_eq!(state(&sought)["phase"], "paused");
    let pending = p.send(json!({"op":"snapshot"})).await;
    assert!(state(&pending)["pausedAfterStart"].is_null());
    assert_eq!(p.saved(0).await["positionMs"], 2500);
    let mut remote = p.event("remote", 2500);
    remote["payload"]["action"] = json!("play");
    single(&p.send(remote).await, "play");
    p.send(p.event("playing", 2500)).await;
    let interrupted = p.send(p.event("paused", 3000)).await;
    assert_eq!(state(&interrupted)["autoplay"], false);
    assert!(state(&interrupted)["pausedAfterStart"].is_null());
    let confirmed = p.send(json!({"op":"snapshot"})).await;
    assert_eq!(state(&confirmed)["pausedAfterStart"], true);
    assert_eq!(p.saved(0).await["positionMs"], 3000);
    let resumed = p.send(p.event("playing", 3000)).await;
    assert_eq!(state(&resumed)["phase"], "playing");
    let late = p.event("playing", 3100);
    single(&p.send(json!({"op":"pause"})).await, "pause");
    ignored(p.send(late).await);
    ignored(p.send(p.event("playing", 3100)).await);
    let mut remote = p.event("remote", 3000);
    remote["payload"]["action"] = json!("next");
    assert_eq!(state(&p.send(remote).await)["index"], 1);
    let late = p.event("ended", 10000);
    let previous = p.send(json!({"op":"previous"})).await;
    assert_eq!(single(&previous, "load")["positionMs"], 3000);
    ignored(p.send(late).await);
    let next = p.send(json!({"op":"select","index":1})).await;
    assert_eq!(state(&next)["index"], 1);
}

#[tokio::test]
async fn queue_edits_keep_decoder_and_clock_and_preserve_completion_across_volume_events() {
    let mut p = Player::new().await;
    p.seed(1, 4200).await;
    p.send(set(1, &p.tracks[..2])).await;
    p.send(p.event("playing", 3100)).await;
    let old_end = p.event("ended", 10000);
    let edited = p
        .send(json!({"op":"update","revision":2,
        "tracks":[p.tracks[1],p.tracks[0]], "index":1,"repeatMode":"one"}))
        .await;
    assert_eq!(state(&edited)["index"], 1);
    assert_eq!(state(&edited)["positionMs"], 3100);
    assert_eq!(single(&edited, "controls")["canNext"], true);
    single(&p.send(json!({"op":"volume","volume":0.4})).await, "volume");
    let looping = p.send(old_end.clone()).await;
    assert_eq!(looping.commands[0]["op"], "seek");
    assert_eq!(looping.commands[1]["op"], "play");
    assert_eq!(state(&looping)["id"], 1);
    ignored(p.send(old_end).await);
    p.send(p.event("seeked", 0)).await;
    p.send(p.event("playing", 200)).await;
    p.send(json!({"op":"update","revision":3,"tracks":p.tracks[..2],
        "index":0,"repeatMode":"all"}))
        .await;
    let next = p.send(p.event("ended", 10000)).await;
    let load = single(&next, "load");
    assert_eq!(load["volume"], 0.4);
    assert_eq!(load["positionMs"], 0);
    assert_eq!(state(&next)["index"], 1);
    let wrapped = p.send(p.event("ended", 10000)).await;
    assert_eq!(state(&wrapped)["index"], 0);
}

#[tokio::test]
async fn index_edit_follows_the_exact_background_item_and_keeps_media_allocations() {
    let mut p = Player::new().await;
    let tracks = vec![
        p.tracks[0].clone(),
        p.tracks[1].clone(),
        p.tracks[1].clone(),
        p.tracks[0].clone(),
    ];
    p.send(set(10, &tracks)).await;
    let edit = json!({"op":"edit","baseRevision":10,"revision":11,
        "repeatMode":"off","order":[2,0,3,1]});
    // Natural playback reached the first occurrence of track two after the
    // view prepared the edit. Its duplicate is moved to the opposite end.
    let advanced = p.send(p.event("ended", 10000)).await;
    assert_eq!(state(&advanced)["index"], 1);
    p.send(p.event("playing", 2350)).await;
    let old_end = p.event("ended", 10000);
    let items = p.engine.queue.tracks.as_ptr();
    let urls: Vec<_> = p
        .engine
        .queue
        .tracks
        .iter()
        .map(|t| t.url.as_ptr())
        .collect();
    let warm = tokio::spawn(std::future::pending::<()>());
    let pending = warm.abort_handle();
    p.engine.warm = Some(Warm(warm));
    let result = p.send(edit).await;
    let controls = single(&result, "controls");
    assert_eq!(controls["canNext"], false);
    assert_eq!(controls["canPrevious"], true);
    assert_eq!(state(&result)["index"], 3);
    assert_eq!(state(&result)["revision"], 11);
    assert_eq!(state(&result)["positionMs"], 2350);
    assert_eq!(state(&result)["phase"], "playing");
    assert_eq!(state(&result)["id"], state(&advanced)["id"]);
    assert_eq!(items, p.engine.queue.tracks.as_ptr());
    for (new, old) in [2, 0, 3, 1].into_iter().enumerate() {
        assert_eq!(p.engine.queue.tracks[new].url.as_ptr(), urls[old]);
    }
    assert!(p.engine.warm.is_none());
    tokio::task::yield_now().await;
    assert!(pending.is_finished());
    let ended = p.send(old_end).await;
    assert_eq!(state(&ended)["phase"], "ended");
    assert!(ended.commands.is_empty());
    let repeated = p
        .send(json!({"op":"edit","baseRevision":11,"revision":12,"repeatMode":"one"}))
        .await;
    assert_eq!(single(&repeated, "controls")["canNext"], true);
    assert_eq!(state(&repeated)["phase"], "ended");
    assert_eq!(state(&repeated)["positionMs"], 10000);
    assert_eq!(state(&repeated)["id"], state(&advanced)["id"]);
    assert_eq!(
        state(&p.send(json!({"op":"snapshot"})).await)["repeatMode"],
        "one"
    );
}

#[tokio::test]
async fn same_name_tracks_keep_their_media_id_through_updates_and_reconnection() {
    let mut p = Player::new().await;
    let mut first = p.tracks[0].clone();
    first["mediaId"] = json!("first");
    let mut second = first.clone();
    second["mediaId"] = json!("second");
    second["occurrence"] = json!(1);
    p.send(set(1, &[first.clone(), second.clone()])).await;
    p.send(p.event("playing", 2200)).await;
    let invalid = edit(1, json!({"refresh":[[0,second]]}));
    assert!(p.engine.apply(&p.core, invalid, false).await.is_err());
    let result = p
        .send(json!({"op":"update","revision":2,"index":0,
        "repeatMode":"off","tracks":[second,first]}))
        .await;
    assert_eq!(state(&result)["index"], 1);
    assert_eq!(state(&result)["positionMs"], 2200);
    assert_eq!(state(&result)["id"], 1);
    let catalog = json!(p.engine.catalog());
    assert_eq!(
        catalog[0],
        json!([second["workId"], "01.wav", "audio", "second", 1])
    );
    assert_eq!(
        catalog[1],
        json!([first["workId"], "01.wav", "audio", "first", 0])
    );
    assert!(!catalog.to_string().contains("http"));
}

#[tokio::test]
async fn swapping_namesakes_prefers_the_unique_active_url_to_a_reused_ordinal() {
    let mut p = Player::new().await;
    let mut a = p.tracks[0].clone();
    a["mediaId"] = json!("same");
    let mut b = a.clone();
    b["url"] = p.tracks[1]["url"].clone();
    b["occurrence"] = json!(1);
    p.send(set(1, &[a.clone(), b.clone()])).await;
    p.send(p.event("playing", 4200)).await;
    p.send(json!({"op":"pause"})).await;
    a["occurrence"] = json!(1);
    b["occurrence"] = json!(0);
    let update = p
        .send(json!({"op":"update","revision":2,"index":0,
        "repeatMode":"off","tracks":[b,a]}))
        .await;
    assert_eq!(state(&update)["index"], 1);
    assert_eq!(state(&update)["positionMs"], 4200);
    assert_eq!(state(&update)["autoplay"], false);
}

#[tokio::test]
async fn namesakes_keep_the_background_track_after_a_partial_url_renewal() {
    let mut p = Player::new().await;
    // Same catalog name, two files. B has a second valid gateway URL.
    let rename = "UPDATE media_files SET relative_path='01.wav' WHERE relative_path='02.mp3'";
    p.core.db.lock().unwrap().execute(rename, []).unwrap();
    let row = |url: &Value, n: u32| {
        let mut track = p.tracks[0].clone();
        track["mediaId"] = json!("same");
        track["url"] = url.clone();
        track["occurrence"] = json!(n);
        track
    };
    let second = p._tmp.path().join("music").join("02.mp3");
    let renewed = json!(p.core.media.local(&second));
    assert_ne!(renewed, p.tracks[1]["url"]);
    let a = |n| row(&p.tracks[0]["url"], n);
    let b = |n| row(&p.tracks[1]["url"], n);
    let fresh = |n| row(&renewed, n);
    let removed = a(1);
    let cases = [
        (vec![a(0), b(1)], vec![fresh(0), a(1)], 0),
        (vec![a(0), b(1), b(2)], vec![b(0), b(1), a(2)], 0),
        // An omitted namesake returns. A did not move, so keep B's ordinal.
        (vec![a(0), b(2)], vec![a(0), fresh(1), fresh(2)], 2),
    ];
    for (before, after, expected) in cases {
        let revision = p.engine.revision + 2;
        p.send(set(revision - 1, &before)).await;
        p.send(p.event("ended", 10000)).await;
        let playing = p.send(p.event("playing", 2700)).await;
        assert_eq!(state(&playing)["phase"], "playing");
        assert_eq!(state(&playing)["index"], 1);
        p.send(json!({"op":"pause"})).await;
        let drop_b = json!({"op":"update","revision":revision,"index":0,
            "repeatMode":"off","tracks":[removed]});
        assert!(p.engine.apply(&p.core, drop_b, false).await.is_err());
        let updated = p
            .send(json!({"op":"update","revision":revision,"index":1,
            "repeatMode":"off","tracks":after}))
            .await;
        assert_eq!(state(&updated)["index"], expected);
        assert_eq!(state(&updated)["id"], state(&playing)["id"]);
        assert_eq!(state(&updated)["positionMs"], 2700);
        assert_eq!(state(&updated)["phase"], "paused");
        assert_eq!(state(&updated)["autoplay"], false);
    }
}

#[tokio::test]
async fn full_refresh_preserves_a_paused_decoder_when_an_earlier_namesake_disappears() {
    for same_id in [false, true] {
        let mut p = Player::new().await;
        let mut first = p.tracks[0].clone();
        first["mediaId"] = json!(if same_id { "song" } else { "first" });
        let mut second = first.clone();
        second["mediaId"] = json!("song");
        first["url"] = p.tracks[1]["url"].clone();
        second["occurrence"] = json!(1);
        let mut start = set(1, &[first, second.clone()]);
        start["index"] = json!(1);
        p.send(start).await;
        p.send(p.event("playing", 4200)).await;
        let paused = p.send(json!({"op":"pause"})).await;
        assert_eq!(state(&paused)["positionMs"], 4200);
        second["occurrence"] = json!(0);
        let refreshed = p
            .send(json!({"op":"update","revision":2,"index":0,
            "repeatMode":"off","tracks":[second]}))
            .await;
        assert_eq!(state(&refreshed)["id"], state(&paused)["id"]);
        assert_eq!(state(&refreshed)["positionMs"], 4200);
        assert_eq!(state(&refreshed)["autoplay"], false);
        assert_eq!(p.engine.queue.current().unwrap().occurrence, 0);
    }
}

#[tokio::test]
async fn same_name_and_id_edits_preserve_the_exact_directory_occurrence() {
    let mut p = Player::new().await;
    let first = p.tracks[0].clone();
    let mut second = first.clone();
    second["occurrence"] = json!(1);
    p.send(set(1, &[first.clone(), second.clone()])).await;
    // The decoder advanced to the second copy while the page still shows the first.
    p.send(p.event("ended", 10000)).await;
    let playing = p.send(p.event("playing", 2300)).await;
    let update = json!({"op":"update","revision":2,"index":0,
        "repeatMode":"off","tracks":[first,second],"history":{"kind":"manual"}});
    let result = p.send(update).await;
    assert_eq!(state(&result)["index"], 1);
    assert_eq!(state(&result)["positionMs"], 2300);
    assert_eq!(state(&result)["id"], state(&playing)["id"]);
    assert_eq!(
        history(&p.core, &first["workId"], true).await["track"],
        "1:audio:01.wav"
    );

    // Neither a refresh nor an entire replacement may substitute its twin.
    for change in [
        edit(2, json!({"refresh":[[1, first]]})),
        json!({"op":"update","revision":3,"index":0,"repeatMode":"off","tracks":[first]}),
    ] {
        assert!(p.engine.apply(&p.core, change, false).await.is_err());
        assert_eq!(p.engine.revision, 2);
        assert_eq!(p.engine.queue.current().unwrap().occurrence, 1);
    }
}

#[tokio::test]
async fn reconnect_retains_the_actual_decoder_while_removing_non_adjacent_gaps() {
    let mut p = Player::new().await;
    let mut twin = p.tracks[0].clone();
    twin["occurrence"] = json!(1);
    let [a, b] = [p.tracks[0].clone(), p.tracks[1].clone()];
    p.send(set(1, &[a.clone(), b.clone(), twin, b, a])).await;
    let retain = edit(1, json!({"retain":[0,2,4]}));
    p.send(p.event("ended", 10000)).await;
    // A newly reached item cannot be removed by a stale browser cursor.
    assert!(p
        .engine
        .apply(&p.core, retain.clone(), false)
        .await
        .is_err());
    p.send(p.event("ended", 10000)).await;
    let playing = p.send(p.event("playing", 3200)).await;
    let updated = p.send(retain.clone()).await;
    assert_eq!(state(&updated)["id"], state(&playing)["id"]);
    assert_eq!(state(&updated)["positionMs"], 3200);
    assert_eq!(state(&updated)["revision"], 2);
    assert_eq!(state(&updated)["index"], 1);
    assert_eq!(state(&updated)["queueLength"], 3);
    assert!(updated.commands.iter().all(|c| c["op"] == "controls"));
    let catalog = p.engine.catalog_value();
    assert_eq!(catalog[1][4], 1);
    assert_eq!(catalog[2][4], 0);
    ignored(p.send(retain).await);
}

#[tokio::test]
async fn small_changes_keep_the_exact_background_item_and_in_flight_end() {
    let mut p = Player::new().await;
    let a = p.tracks[0].clone();
    let b = p.tracks[1].clone();
    p.send(set(1, &[a.clone(), b.clone(), b.clone()])).await;
    let insert = edit(1, json!({"splice":{"at":0,"remove":0,"insert":[a]}}));
    let advanced = p.send(p.event("ended", 10000)).await;
    p.send(p.event("playing", 2300)).await;
    let ended = p.event("ended", 10000);
    let original = p.engine.queue.tracks[1].url.as_ptr();
    let inserted = p.send(insert.clone()).await;
    assert_eq!(state(&inserted)["index"], 2);
    assert_eq!(state(&inserted)["queueLength"], 4);
    assert!(inserted.commands.is_empty());
    ignored(p.send(insert).await);
    for (base, delta, index) in [
        (2, json!({"move":[0,3]}), 1),
        (3, json!({"move":[3,0]}), 2),
        (4, json!({"move":[2,0]}), 0),
        (5, json!({"move":[0,2]}), 2),
        (6, json!({"splice":{"at":0,"remove":2,"insert":[]}}), 0),
    ] {
        let result = p.send(edit(base, delta)).await;
        assert_eq!(state(&result)["index"], index);
        assert_eq!(state(&result)["id"], state(&advanced)["id"]);
        assert_eq!(state(&result)["positionMs"], 2300);
        assert_eq!(p.engine.queue.current().unwrap().url.as_ptr(), original);
        assert!(result.commands.iter().all(|c| c["op"] == "controls"));
    }
    let mut fresh = b.clone();
    fresh["title"] = json!("refreshed");
    let result = p.send(edit(7, json!({"refresh":[[0,fresh],[1,b]]}))).await;
    assert_eq!(state(&result)["id"], state(&advanced)["id"]);
    assert_eq!(state(&result)["positionMs"], 2300);
    assert_eq!(p.engine.queue.current().unwrap().title(), "refreshed");
    assert!(result.commands.is_empty());
    let next = p.send(ended).await;
    assert_eq!(single(&next, "load")["id"], 3);
    assert_eq!(state(&next)["index"], 1);
}

#[tokio::test]
async fn invalid_deltas_cannot_partially_mutate_the_queue_or_remove_a_background_track() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks)).await;
    p.send(p.event("ended", 10000)).await;
    let before = p.engine.state(true);
    let catalog = json!(p.engine.catalog());
    let mut fresh = p.tracks[0].clone();
    fresh["title"] = json!("must not change");
    let mut invalid = p.tracks[1].clone();
    invalid["url"] = json!("");
    for change in [
        json!({"move":[0,3]}),
        json!({"move":[-1,1]}),
        json!({"move":[1,2],"order":[0,2,1]}),
        json!({"move":[1,1]}),
        json!({"retain":[]}),
        json!({"retain":[0,2]}),
        json!({"retain":[1,1]}),
        json!({"retain":[1,0]}),
        json!({"retain":[1,3]}),
        json!({"retain":[1,-1]}),
        json!({"splice":{"at":1,"remove":1,"insert":[]}}),
        json!({"splice":{"at":0,"remove":2,"insert":[]}}),
        json!({"splice":{"at":0,"remove":0,"insert":[]}}),
        json!({"splice":{"at":3,"remove":usize::MAX,"insert":[]}}),
        json!({"splice":{"at":usize::MAX,"remove":1,"insert":[]}}),
        json!({"splice":{"at":0,"remove":1,"insert":[fresh]}}),
        json!({"splice":{"at":3,"remove":0,"insert":[fresh,invalid]}}),
        json!({"splice":{"at":3,"remove":0,"insert":vec![&fresh;65]}}),
        json!({"refresh":[]}),
        json!({"refresh":[[0,fresh],[0,fresh]]}),
        json!({"refresh":[[0,fresh],[1,invalid]]}),
        json!({"refresh":[[0,fresh],[1,fresh]]}),
        json!({"refresh":[[0,fresh],[3,fresh]]}),
        json!({"misspelled":[0,2]}),
    ] {
        let request = edit(1, change);
        assert!(p.engine.apply(&p.core, request, true).await.is_err());
        assert_eq!(p.engine.state(true), before);
        assert_eq!(json!(p.engine.catalog()), catalog);
        assert_ne!(p.engine.queue.tracks[0].title(), "must not change");
    }
    ignored(p.send(edit(2, json!({"move":[0,2]}))).await);
    let mut forged = p.tracks[1].clone();
    forged["url"] = p.tracks[0]["url"].clone();
    let denied = p.send(edit(1, json!({"refresh":[[1,forged]]}))).await;
    assert_eq!(state(&denied)["code"], "permission");
    single(&denied, "stop");
    assert!(p.engine.routes.is_empty());
}

#[tokio::test]
async fn invalid_permutations_and_stale_edits_are_atomic() {
    let mut p = Player::new().await;
    p.send(set(4, &p.tracks)).await;
    p.send(p.event("playing", 1500)).await;
    let current = p.engine.state(true);
    let catalog = json!(p.engine.catalog());
    p.engine.warm = Some(Warm(tokio::spawn(std::future::pending::<()>())));
    let edit =
        json!({"op":"edit","baseRevision":4,"revision":5,"repeatMode":"all","order":[2,1,0]});
    for (key, bad) in [
        ("order", Value::Null),
        ("order", json!([])),
        ("order", json!([0, 1])),
        ("order", json!([0, 1, 2, 3])),
        ("order", json!([0, 2, 2])),
        ("order", json!([1, 2, 3])),
        ("order", json!([2, -1, 0])),
        ("order", json!([0, 1.5, 2])),
        ("order", json!([0, 1, "2"])),
        ("order", json!([0, 1, 4294967298_u64])),
        ("repeatMode", json!("bad")),
        ("baseRevision", Value::Null),
        ("revision", json!(MAX_SAFE + 1)),
    ] {
        let mut request = edit.clone();
        request[key] = bad;
        assert!(p.engine.apply(&p.core, request, true).await.is_err());
    }
    for (base, revision) in [(4, 4), (4, 3), (3, 5), (5, 6)] {
        let mut old = edit.clone();
        old["baseRevision"] = json!(base);
        old["revision"] = json!(revision);
        ignored(p.send(old).await);
    }
    assert_eq!(p.engine.state(true), current);
    assert_eq!(json!(p.engine.catalog()), catalog);
    assert!(p.engine.warm.is_some());
    let result = p.send(edit.clone()).await;
    assert_eq!(state(&result)["index"], 2);
    assert!(p.engine.warm.is_none());
    ignored(p.send(edit).await);
    p.send(json!({"op":"stop"})).await;
    ignored(
        p.send(json!({"op":"edit","baseRevision":5,"revision":6,"repeatMode":"one"}))
            .await,
    );
    assert_eq!(p.engine.revision, 5);
}

#[tokio::test]
async fn bounded_network_retry_preserves_position_and_never_restarts_user_pause() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    p.send(p.event("playing", 4300)).await;
    let failure = |p: &Player, code: &str| {
        let mut msg = p.event("error", 0);
        msg["payload"]["code"] = json!(code);
        msg
    };
    let late = failure(&p, "network");
    let retry = p.send(late.clone()).await;
    assert_eq!(single(&retry, "load")["positionMs"], 4300);
    assert_eq!(state(&retry)["id"], 2);
    assert!(retry.network_retry);
    ignored(p.send(late).await);
    for serial in [0, 1, p.engine.serial + 1] {
        let mut outside_load = failure(&p, "network");
        outside_load["payload"]["serial"] = json!(serial);
        ignored(p.send(outside_load).await);
    }
    p.send(p.event("waiting", 4300)).await;
    assert_eq!(
        state(&p.send(p.event("ready", 0)).await)["positionMs"],
        4300
    );
    let failed = p.send(failure(&p, "network")).await;
    single(&failed, "stop");
    assert_eq!(state(&failed)["phase"], "error");
    assert_eq!(state(&failed)["code"], "network");
    let resumed = p.send(json!({"op":"recover"})).await;
    assert_eq!(single(&resumed, "load")["positionMs"], 4300);
    assert!(resumed.network_retry);
    ignored(p.send(json!({"op":"recover"})).await);
    p.send(failure(&p, "network")).await;
    p.send(json!({"op":"pause"})).await;
    assert!(p.send(json!({"op":"recover"})).await.commands.is_empty());
    let manual = p.send(json!({"op":"toggle"})).await;
    single(&manual, "load");
    assert!(manual.network_retry);
    let web = p.send(failure(&p, "decode")).await;
    single(&web, "stop");
    assert_eq!(state(&web)["phase"], "web");
    assert_eq!(state(&web)["positionMs"], 4300);
    assert!(p.send(json!({"op":"recover"})).await.commands.is_empty());
    p.send(set(2, &p.tracks)).await;
    let video = p.send(json!({"op":"select","index":2})).await;
    single(&video, "stop");
    assert_eq!(state(&video)["phase"], "web");
}

#[tokio::test]
async fn headphones_removed_cancels_network_resume_even_without_a_decoder() {
    for already_recovering in [false, true] {
        let mut p = Player::new().await;
        p.send(set(1, &p.tracks[..2])).await;
        p.send(p.event("playing", 4300)).await;
        for op in ["load", "stop"] {
            let mut failure = p.event("error", 0);
            failure["payload"]["code"] = json!("network");
            single(&p.send(failure).await, op);
        }
        if already_recovering {
            single(&p.send(json!({"op":"recover"})).await, "load");
        }
        let unplugged = p.engine.headphones_removed(&p.core).await.unwrap();
        assert_eq!(state(&unplugged)["autoplay"], false);
        assert_eq!(state(&unplugged)["positionMs"], 4300);
        if already_recovering {
            single(&unplugged, "pause");
            ignored(p.send(p.event("playing", 4300)).await);
        } else {
            assert!(unplugged.commands.is_empty());
            assert_eq!(state(&unplugged)["phase"], "error");
            assert_eq!(state(&unplugged)["code"], "network");
        }
        ignored(p.send(json!({"op":"recover"})).await);
        let resumed = p.send(json!({"op":"toggle"})).await;
        if already_recovering {
            single(&resumed, "play");
        } else {
            assert_eq!(single(&resumed, "load")["positionMs"], 4300);
        }
    }
}

#[tokio::test]
async fn headphones_removed_does_not_repeat_a_native_pause_or_take_over_web_media() {
    let mut p = Player::new().await;
    ignored(p.engine.headphones_removed(&p.core).await.unwrap());
    p.send(set(1, &p.tracks)).await;
    p.send(p.event("playing", 3200)).await;
    p.send(p.event("paused", 3300)).await;
    ignored(p.engine.headphones_removed(&p.core).await.unwrap());
    ignored(p.send(p.event("playing", 3400)).await);
    single(&p.send(json!({"op":"play"})).await, "play");
    single(&p.send(json!({"op":"pause"})).await, "pause");
    ignored(p.engine.headphones_removed(&p.core).await.unwrap());
    let web = p.send(json!({"op":"select","index":2})).await;
    assert_eq!(state(&web)["phase"], "web");
    ignored(p.engine.headphones_removed(&p.core).await.unwrap());
    assert_eq!(p.engine.state(false), *state(&web));
}

#[tokio::test]
async fn typed_decoder_samples_preserve_system_controls_and_reject_stale_clocks() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    let wire = |raw: &str| serde_json::from_str::<DecoderEvent>(raw).unwrap();
    let callback =
        wire(r#"{"event":"time","id":1,"serial":1,"positionMs":5400,"durationMs":10000}"#);
    assert!(callback.is_time());
    ignored(
        p.engine
            .apply_decoder(&p.core, &callback, false, true)
            .await
            .unwrap(),
    );
    assert_eq!(p.saved(0).await["positionMs"], 5400);
    let seek = wire(r#"{"event":"remote","id":1,"serial":1,"action":"seek","positionMs":1250}"#);
    let requested = p
        .engine
        .apply_decoder(&p.core, &seek, false, true)
        .await
        .unwrap();
    assert_eq!(single(&requested, "seek")["positionMs"], 1250);
    ignored(
        p.engine
            .apply_decoder(&p.core, &callback, false, false)
            .await
            .unwrap(),
    );
    let ack = wire(r#"{"event":"seeked","id":1,"serial":2,"positionMs":1250}"#);
    let done = p
        .engine
        .apply_decoder(&p.core, &ack, false, true)
        .await
        .unwrap();
    assert_eq!(state(&done)["positionMs"], 1250);
    assert_eq!(p.saved(0).await["positionMs"], 1250);
    let next = wire(r#"{"event":"remote","action":"next","id":1,"serial":2}"#);
    let advanced = p
        .engine
        .apply_decoder(&p.core, &next, false, true)
        .await
        .unwrap();
    assert_eq!(single(&advanced, "load")["id"], 2);
    assert_eq!(state(&advanced)["index"], 1);
    ignored(
        p.engine
            .apply_decoder(&p.core, &callback, false, false)
            .await
            .unwrap(),
    );
    assert!(serde_json::from_str::<DecoderEvent>(r#"{"event":"set","id":2,"serial":3}"#).is_err());
    assert!(
        serde_json::from_str::<DecoderEvent>(r#"{"event":"time","id":2,"serial":-1}"#).is_err()
    );
}

#[tokio::test]
async fn replaced_rows_release_their_storage_and_reconnect_exposes_only_identities() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    let original = Arc::downgrade(&p.engine.queue.tracks[0]);
    let other = Arc::downgrade(&p.engine.queue.tracks[1]);
    p.send(p.event("time", 5300)).await;
    assert_eq!(original.strong_count(), 1);
    let mut fresh = p.tracks[0].clone();
    fresh["title"] = json!("refreshed");
    p.send(edit(1, json!({"refresh":[[0,fresh]]}))).await;
    assert!(original.upgrade().is_none());
    let catalog = p.engine.catalog_value();
    assert_eq!(catalog, json!(p.engine.catalog()));
    assert!(!catalog.to_string().contains("http"));
    p.send(edit(2, json!({"splice":{"at":1,"remove":1,"insert":[]}})))
        .await;
    assert!(other.upgrade().is_none());
    let active = Arc::downgrade(&p.engine.queue.tracks[0]);
    p.send(json!({"op":"stop"})).await;
    assert!(active.upgrade().is_none());
    assert_eq!(p.engine.routes.capacity(), 0);
}

#[tokio::test]
async fn hidden_ticks_skip_ui_states_but_keep_clock_checkpoints_and_revocation() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    p.send(p.event("playing", 1000)).await;
    let malformed = p.event("ended", 10000);
    assert!(p
        .engine
        .apply_background_tick(&p.core, &malformed["payload"], true)
        .await
        .is_err());
    let mut stale = p.event("time", 9999);
    stale["payload"]["id"] = json!(0);
    ignored(
        p.engine
            .apply_background_tick(&p.core, &stale["payload"], true)
            .await
            .unwrap(),
    );
    for i in 1..=20 {
        let tick = p.event("time", 1000 + i * 250);
        ignored(
            p.engine
                .apply_background_tick(&p.core, &tick["payload"], true)
                .await
                .unwrap(),
        );
    }
    let snapshot = p.send(json!({"op":"snapshot"})).await;
    assert_eq!(state(&snapshot)["positionMs"], 6000);
    assert_eq!(state(&snapshot)["bufferedMs"], 10000);
    assert_eq!(p.saved(0).await["positionMs"], 5000);
    p.core
        .dispatch("library:clearRootIndex", json!({"rootId":1}))
        .await
        .unwrap();
    let tick = p.event("time", 10000);
    let denied = p
        .engine
        .apply_background_tick(&p.core, &tick["payload"], true)
        .await
        .unwrap();
    single(&denied, "stop");
    assert_eq!(state(&denied)["phase"], "error");
    assert_eq!(state(&denied)["code"], "permission");
    assert!(p.engine.routes.is_empty());
}

#[tokio::test]
async fn revoked_grant_during_play_stops_without_fallback_or_stale_checkpoint() {
    let mut p = Player::new().await;
    p.seed(0, 1000).await;
    p.send(set(1, &p.tracks[..2])).await;
    let path = p
        .core
        .durable_url(p.tracks[0]["url"].as_str().unwrap())
        .unwrap();
    p.send(p.event("playing", 3400)).await;
    let mut unsupported = p.event("error", 3400);
    unsupported["payload"]["code"] = json!("unsupported");
    p.core
        .dispatch("library:clearRootIndex", json!({"rootId":1}))
        .await
        .unwrap();
    // The decoder callback won the race against the host's revalidate call.
    let failure = p.send(unsupported.clone()).await;
    assert_eq!(state(&failure)["code"], "permission");
    assert_eq!(state(&failure)["phase"], "error");
    assert!(p.engine.routes.is_empty());
    single(&failure, "stop");
    ignored(p.send(unsupported).await);
    ignored(p.send(json!({"op":"recover"})).await);
    let saved = p
        .core
        .dispatch("playback:getState", json!(path))
        .await
        .unwrap();
    assert_eq!(saved["positionMs"], 1000);
}

#[tokio::test]
async fn long_gateway_handles_fit_snapshots_and_edits_without_widening_plain_url_limits() {
    let mut p = Player::new().await;
    let raw = format!("https://example.invalid/file.mp3?{}", "a".repeat(32_000));
    let mut track = p.tracks[1].clone();
    let handle = p.core.media.remote(&raw, None, "fixture", true);
    let cover = p.core.media.remote(&raw, None, "fixture", false);
    assert!(handle.len() > 32768 && cover.len() > 32768);
    track["url"] = json!(handle);
    track["artwork"] = json!(cover);
    p.send(set(1, &[p.tracks[0].clone(), track.clone()])).await;
    p.send(edit(1, json!({"refresh":[[1,track]]}))).await;
    p.send(edit(
        2,
        json!({"splice":{"at":2,"remove":0,"insert":[track]}}),
    ))
    .await;
    let before = p.engine.state(true);
    for field in ["url", "artwork"] {
        let mut bad = track.clone();
        bad[field] = json!("a".repeat(32769));
        let invalid = edit(3, json!({"refresh":[[1,bad]]}));
        assert!(p.engine.apply(&p.core, invalid, false).await.is_err());
        assert_eq!(before, p.engine.state(true));
    }
    // A correctly issued handle still cannot authorize a different work.
    let denied = p.send(json!({"op":"next"})).await;
    single(&denied, "stop");
    assert_eq!(state(&denied)["code"], "permission");
}

#[tokio::test]
async fn only_live_work_scoped_gateway_links_reach_the_decoder() {
    let mut p = Player::new().await;
    let mut item = p.tracks[0].clone();
    item["artwork"] = json!("https://outside.invalid/cover.jpg");
    let ok = p.send(set(1, &[item])).await;
    assert_eq!(single(&ok, "load")["artwork"], Value::Null);
    let raw = p
        .core
        .durable_url(p.tracks[0]["url"].as_str().unwrap())
        .unwrap();
    let handle = p.tracks[0]["url"].as_str().unwrap();
    let mut invalid = vec![
        ("url", json!(raw)),
        ("url", json!("file:///outside.wav")),
        (
            "url",
            json!(p.core.local_url(&p._tmp.path().join("unknown.mp3"))),
        ),
        ("url", json!("https://outside.invalid/music.wav")),
        ("url", json!(format!("{handle}/../../health"))),
        ("url", json!(format!("{handle}?a=1"))),
        ("url", p.tracks[0]["artwork"].clone()),
        ("workId", json!("local:root-2:folder:.")),
        ("relativePath", json!("02.mp3")),
    ];
    for (i, (field, value)) in invalid.drain(..).enumerate() {
        let mut item = p.tracks[0].clone();
        item[field] = value;
        let denied = p.send(set(2 + i as u64, &[item])).await;
        assert_eq!(state(&denied)["code"], "permission");
        assert_eq!(state(&denied)["phase"], "error");
        assert!(denied.commands.iter().all(|c| c["op"] == "stop"));
        if i == 0 {
            single(&denied, "stop");
        }
    }
    p.send(set(20, &p.tracks)).await;
    p.core
        .dispatch("library:clearRootIndex", json!({"rootId":1}))
        .await
        .unwrap();
    let revoke = p.send(json!({"op":"revalidate"})).await;
    single(&revoke, "stop");
    assert_eq!(state(&revoke)["code"], "permission");
    let next = p.send(json!({"op":"next"})).await;
    assert_eq!(state(&next)["code"], "permission");
    assert!(next.commands.is_empty());
}

#[tokio::test]
async fn snapshot_shares_one_long_cover_but_authorizes_each_track_separately() {
    let mut p = Player::new().await;
    let raw = format!("https://example.invalid/art.jpg?{}", "x".repeat(32_000));
    let cover = p.core.media.remote(&raw, None, "fixture", false);
    let mut rows = vec![with_owner(&p.tracks[1], 0); 10_000];
    rows[0] = p.tracks[0].clone();
    rows[0]["artwork"] = json!(cover);
    rows[2]["url"] = p.tracks[0]["url"].clone();
    let load = single(&p.send(set(1, &rows)).await, "load");
    assert_eq!(load["artwork"], Value::Null);
    let first = &p.engine.queue.tracks[0].work;
    assert_eq!(first.artwork.as_deref(), Some(cover.as_str()));
    assert_eq!(Arc::strong_count(first), 10_000);
    let next = p.send(json!({"op":"next"})).await;
    single(&next, "load");
    assert_eq!(state(&next)["index"], 1);
    let denied = p.send(json!({"op":"next"})).await;
    assert_eq!(state(&denied)["code"], "permission");
    single(&denied, "stop");
}

#[tokio::test]
async fn work_references_are_local_to_one_snapshot_and_must_target_a_matching_full_row() {
    let mut p = Player::new().await;
    let first = p.tracks[0].clone();
    let second = with_owner(&p.tracks[1], 0);
    p.send(set(1, &[first.clone(), second.clone()])).await;
    let before = p.engine.state(true);
    let mut invalid = vec![
        set(2, std::slice::from_ref(&second)),
        set(2, &[with_owner(&first, 1), first.clone()]),
        set(2, &[first.clone(), second.clone(), with_owner(&first, 1)]),
        edit(1, json!({"refresh":[[1,second]]})),
        edit(1, json!({"splice":{"at":1,"remove":0,"insert":[second]}})),
    ];
    for (key, value) in [
        ("workRef", json!(-1)),
        ("workRef", json!(0.5)),
        ("workRef", json!(null)),
        ("workRef", json!("0")),
        ("workRef", json!(100)),
        ("workId", json!("another-work")),
        ("artist", json!("new artist")),
        ("album", json!("")),
        ("artwork", json!(null)),
        ("url", json!("")),
    ] {
        let mut bad = second.clone();
        bad[key] = value;
        let mut update = set(2, &[first.clone(), bad]);
        update["op"] = json!("update");
        invalid.push(update);
    }
    for command in invalid {
        assert!(
            p.engine
                .apply(&p.core, command.clone(), false)
                .await
                .is_err(),
            "{command}"
        );
        assert_eq!(before, p.engine.state(true));
    }
}

#[tokio::test]
async fn ten_thousand_items_have_constant_size_events_and_no_catalog_lock_on_ticks() {
    let mut p = Player::new().await;
    let tracks = vec![p.tracks[0].clone(); 10_000];
    const BASE: u64 = 1_797_696_936_438_000;
    let mode = json!({"op":"edit","baseRevision":BASE,"revision":BASE+1,"repeatMode":"one"});
    let reorder = json!({"op":"edit","baseRevision":BASE+1,"revision":BASE+2,
        "repeatMode":"off","order":(0..tracks.len()).rev().collect::<Vec<_>>()});
    let full_bytes = json!({"op":"update","revision":BASE+1,"repeatMode":"one",
        "index":0,"tracks":tracks})
    .to_string()
    .len();
    let mode_bytes = mode.to_string().len();
    let order_bytes = reorder.to_string().len();
    eprintln!(
        "10000 tracks, JSON bytes: full={full_bytes}, mode={mode_bytes}, order={order_bytes}"
    );
    assert!(mode_bytes < 128 && order_bytes < 50_000 && order_bytes < full_bytes / 50);
    single(&p.send(set(BASE, &tracks)).await, "load");
    assert_eq!(p.engine.queue.tracks.len(), 10_000);
    assert_eq!(Arc::strong_count(&p.engine.queue.tracks[0].work), 10_000);
    let original = p.engine.queue.tracks.as_ptr();
    let url = p.engine.queue.tracks[0].url.as_ptr();
    let (locked, ready) = tokio::sync::oneshot::channel();
    let (release, go) = std::sync::mpsc::channel();
    let owner = p.core.clone();
    let hold = tokio::task::spawn_blocking(move || {
        let _lock = owner.db.lock().unwrap();
        locked.send(()).unwrap();
        go.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    ready.await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        let repeated = p.send(mode).await;
        assert_eq!(single(&repeated, "controls")["canPrevious"], true);
        assert_eq!(state(&repeated)["index"], 0);
        assert_eq!(original, p.engine.queue.tracks.as_ptr());
        let moved = p.send(reorder).await;
        assert_eq!(single(&moved, "controls")["canNext"], false);
        assert_eq!(state(&moved)["index"], 9999);
        assert_eq!(original, p.engine.queue.tracks.as_ptr());
        assert_eq!(url, p.engine.queue.tracks[9999].url.as_ptr());
        assert_eq!(Arc::strong_count(&p.engine.queue.tracks[0].work), 10_000);
        for t in 0..100 {
            let tick = p.send(p.event("time", t * 80)).await;
            if t == 63 {
                // Under contention the first 5s checkpoint is deferred by
                // one second. The following ticks must retain the live clock.
                assert_eq!(p.engine.clock.last_saved, 0);
                assert_eq!(p.engine.clock.save_at, 6040);
            }
            assert!(state(&tick).to_string().len() < 512);
            assert_eq!(state(&tick)["queueLength"], 10000);
            assert!(tick.commands.is_empty());
        }
    })
    .await
    .unwrap();
    release.send(()).unwrap();
    hold.await.unwrap();
    assert!(p.saved(0).await.is_null());
    p.send(p.event("time", 9200)).await;
    assert_eq!(p.saved(0).await["positionMs"], 9200);
    let owner = Arc::downgrade(&p.engine.queue.tracks[0].work);
    let mut fresh = p.tracks[0].clone();
    fresh["title"] = json!("new title");
    let mut request_sizes = Vec::new();
    for (offset, change, length, index) in [
        (
            2,
            json!({"splice":{"at":10000,"remove":0,"insert":[p.tracks[1]]}}),
            10001,
            9999,
        ),
        (
            3,
            json!({"splice":{"at":1,"remove":0,"insert":[p.tracks[1]]}}),
            10002,
            10000,
        ),
        (4, json!({"move":[10000,1]}), 10002, 1),
        (5, json!({"refresh":[[0,fresh],[10000,fresh]]}), 10002, 1),
        (
            6,
            json!({"splice":{"at":2,"remove":10000,"insert":[]}}),
            2,
            1,
        ),
    ] {
        let request = edit(BASE + offset, change);
        let bytes = request.to_string().len();
        assert!(bytes < 1200);
        request_sizes.push(bytes);
        let result = p.send(request).await;
        assert_eq!(state(&result)["queueLength"], length);
        assert_eq!(state(&result)["index"], index);
        assert_eq!(state(&result)["id"], 1);
        assert_eq!(state(&result)["positionMs"], 9200);
        assert!(result.commands.iter().all(|c| c["op"] == "controls"));
        assert_eq!(p.engine.queue.current().unwrap().url.as_ptr(), url);
        assert_eq!(owner.strong_count(), length);
    }
    eprintln!("10000 tracks, JSON bytes [append, insert, move, refresh two, delete]: {request_sizes:?}, additional loads: 0");
    assert!(p.engine.queue.tracks.capacity() <= 256);
    p.send(json!({"op":"stop"})).await;
    assert_eq!(p.engine.queue.tracks.capacity(), 0);
    assert!(owner.upgrade().is_none());
}

#[tokio::test]
async fn background_prefetch_uses_only_granted_bytes_and_queues_never_change_accounts() {
    use axum::{
        http::{header, HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    let mut p = Player::new().await;
    let calls = Arc::new(AtomicUsize::new(0));
    let hits = calls.clone();
    let site = Router::new()
        .route("/api/health",get(|| async { "OK" }))
        .route("/api/auth/me",post(|| async { Json(json!({"token":"granted-access"})) }))
        .route("/api/works",get(|| async { Json(json!({"works":[{"id":42}]})) }))
        .route("/api/tracks/42",get(|| async {
            Json(json!([
                {"title":"a.mp3","type":"audio","duration":10,"hash":"1","mediaStreamUrl":"/api/media/1?token=upstream"},
                {"title":"a.mp3","type":"audio","duration":10,"hash":"2","mediaStreamUrl":"/api/media/2"}
            ]))
        }))
        .route("/api/media/{id}",get(move |headers: HeaderMap| {
            hits.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer granted-access");
                assert!(headers[header::RANGE].to_str().unwrap().starts_with("bytes=0-"));
                (StatusCode::PARTIAL_CONTENT,[(header::CONTENT_RANGE,"bytes 0-7/8"),
                    (header::CONTENT_TYPE,"audio/mpeg")],"abcdefgh")
            }
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let second_site = site.clone();
    let server = tokio::spawn(async move { axum::serve(listener, site).await.unwrap() });
    let core = p.core.clone();
    let connect = |name: &str| {
        core.dispatch(
            "kikoeru:connect",
            json!({"serverUrl":base,"username":name,"password":"fixture"}),
        )
    };
    let root = connect("listener").await.unwrap()["root"]["id"].clone();
    let mut work = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root}))
        .await
        .unwrap()["items"][0]
        .clone();
    let fetch = || core.dispatch("kikoeru:getTracks", json!({"rootId":root,"workId":42}));
    let manifest = fetch().await.unwrap();
    work["mediaFiles"] = manifest["mediaFiles"].clone();
    let a = track(&work["mediaFiles"][0], &work);
    let b = track(&work["mediaFiles"][1], &work);
    let queue = vec![p.tracks[0].clone(), a.clone(), with_owner(&b, 1)];
    let first = single(&p.send(set(1, &queue)).await, "load");
    let playing = p.event("playing", 7000);
    p.engine.apply(&core, playing, false).await.unwrap();
    assert!(p.engine.warm.is_none());
    // AVPlayer omits the field when no loaded range contains the playhead.
    let mut gap = p.event("time", 7200);
    gap["payload"].as_object_mut().unwrap().remove("bufferedMs");
    p.send(gap).await;
    assert!(p.engine.warm.is_none());
    let mut short = p.event("time", 7300);
    short["payload"]["bufferedMs"] = json!(8300);
    p.send(short).await;
    assert!(p.engine.warm.is_none());
    let hidden = p.event("time", 7500);
    ignored(
        p.engine
            .apply_background_tick(&core, &hidden["payload"], true)
            .await
            .unwrap(),
    );
    let job = &p.engine.warm.as_ref().unwrap().0;
    tokio::time::timeout(Duration::from_secs(3), async {
        while !job.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let advance = p.send(p.event("ended", 10000)).await;
    assert!(p.engine.warm.is_none());
    let load = single(&advance, "load");
    let gateway = first["url"]
        .as_str()
        .unwrap()
        .split_once("/kuma/")
        .unwrap()
        .0;
    for field in ["url", "artwork"] {
        assert!(load[field]
            .as_str()
            .unwrap()
            .starts_with(&format!("{gateway}/kuma/")));
    }
    assert!(!load.to_string().contains("upstream"));
    assert!(!state(&advance).to_string().contains("http"));
    let read = || {
        core.http
            .get(load["url"].as_str().unwrap())
            .header(header::RANGE, "bytes=2-4")
            .send()
    };
    assert_eq!(read().await.unwrap().bytes().await.unwrap(), "cde");
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // No rememberWork yet. Persist on pause anyway, then attach the saved
    // clock to the work card after the view comes back and supplies its files.
    p.send(p.event("playing", 2100)).await;
    p.send(json!({"op":"pause"})).await;
    let saved = core
        .dispatch("playback:getState", a["url"].clone())
        .await
        .unwrap();
    assert_eq!(saved["positionMs"], 2100);
    core.dispatch("playback:rememberWork", json!({"rootId":root,"work":work}))
        .await
        .unwrap();
    p.send(json!({"op":"play"})).await;
    let progress = p.send(p.event("playing", 7200)).await;
    assert_eq!(state(&progress)["progressWorkId"], work["id"]);
    assert_eq!(state(&progress)["progress"], 0.36);

    // Playing at 7200 ms can start a second, asynchronous prefetch. The
    // next scenario checks a single periodic checkpoint on another engine.
    // Let the first engine finish its grant lookups before that checkpoint,
    // which deliberately defers for a second if the catalog is busy.
    if let Some(mut warm) = p.engine.warm.take() {
        tokio::time::timeout(Duration::from_secs(3), &mut warm.0)
            .await
            .unwrap()
            .unwrap();
    }

    // A local queue can acquire one new remote source by insertion. Later
    // changes must never bind a track in that queue to a different account.
    let mut mixed = Engine::default();
    let local = mixed
        .apply(&core, set(1, &p.tracks[..1]), false)
        .await
        .unwrap();
    single(&local, "load");
    let append = edit(1, json!({"splice":{"at":1,"remove":0,"insert":[a,b]}}));
    let result = mixed.apply(&core, append, false).await.unwrap();
    assert_eq!(state(&result)["queueLength"], 3);
    let select = json!({"op":"next","revision":2});
    single(&mixed.apply(&core, select, false).await.unwrap(), "load");

    // The two remote rows intentionally have identical relative paths.
    // A late save for the second track must never rewrite the first.
    assert_eq!(a["relativePath"], b["relativePath"]);
    assert_ne!(a["mediaId"], b["mediaId"]);
    let select = json!({"op":"next","revision":2});
    single(&mixed.apply(&core, select, false).await.unwrap(), "load");
    let tick = json!({"op":"event","payload":{"event":"playing","id":mixed.id,"serial":mixed.serial,
        "positionMs":5300,"durationMs":10000}});
    mixed.apply(&core, tick, false).await.unwrap();
    let ambiguous = core
        .dispatch(
            "playback:saveState",
            json!({"workId":work["id"],"relativePath":b["relativePath"],
        "positionMs":9999,"durationMs":10000}),
        )
        .await
        .unwrap();
    assert_eq!(ambiguous["ok"], false);
    for (item, expected) in [(&a, 7200), (&b, 5300)] {
        let saved = core
            .dispatch("playback:getState", item["url"].clone())
            .await
            .unwrap();
        assert_eq!(saved["positionMs"], expected);
    }
    let previous = json!({"op":"previous","revision":2});
    single(&mixed.apply(&core, previous, false).await.unwrap(), "load");

    // The second user also receives grants for identical raw URLs. They must
    // not validate a decoder, disk hit or future item from the old queue.
    connect("other").await.unwrap();
    let refreshed = fetch().await.unwrap();
    let second_a = track(&refreshed["mediaFiles"][0], &work);
    let second_b = track(&refreshed["mediaFiles"][1], &work);
    let append = edit(2, json!({"splice":{"at":2,"remove":0,"insert":[second_b]}}));
    let rejected = mixed.apply(&core, append, false).await.unwrap();
    assert_eq!(state(&rejected)["code"], "permission");
    single(&rejected, "stop");
    mixed
        .apply(&core, edit(3, json!({"refresh":[[1,second_a]]})), false)
        .await
        .unwrap();
    for command in [
        json!({"op":"play","revision":4}),
        json!({"op":"next","revision":4}),
    ] {
        let denied = mixed.apply(&core, command, false).await.unwrap();
        assert!(denied.commands.is_empty());
        assert_eq!(state(&denied)["code"], "permission");
    }
    assert_eq!(read().await.unwrap().status(), StatusCode::FORBIDDEN);
    let revoke = p.send(json!({"op":"revalidate"})).await;
    assert_eq!(state(&revoke)["code"], "permission");
    assert!(p.engine.warm.is_none());
    single(&revoke, "stop");
    assert_eq!(read().await.unwrap().status(), StatusCode::NOT_FOUND);
    let mut edited = set(2, &queue);
    edited["op"] = json!("update");
    edited["index"] = json!(1);
    p.send(edited).await;
    let denied = p.send(json!({"op":"next"})).await;
    assert!(denied.commands.is_empty());
    assert_eq!(state(&denied)["code"], "permission");
    let mut stale = a.clone();
    stale["url"] = load["url"].clone();
    let replay = p.send(set(3, &[stale])).await;
    assert_eq!(state(&replay)["code"], "permission");
    let mut wrong = b.clone();
    wrong["workId"] = json!(format!("kikoeru:root-{root}:99"));
    assert_eq!(state(&p.send(set(4, &[wrong])).await)["code"], "permission");
    let mut forged = b.clone();
    forged["url"] = json!(format!("{base}/api/auth/me"));
    assert_eq!(
        state(&p.send(set(5, &[forged])).await)["code"],
        "permission"
    );
    let new = single(&p.send(set(6, &[a.clone(), b])).await, "load");
    assert_ne!(new["url"], load["url"]);
    assert!(new["artwork"].is_null());

    // Switching self-hosted servers retires the first root. An edit must
    // keep the new owner's clock even though the old server had the same
    // work number and filename. Jumping back to the stale item is denied.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let second = tokio::spawn(async move { axum::serve(listener, second_site).await.unwrap() });
    let identity = core
        .dispatch(
            "kikoeru:connect",
            json!({"serverUrl":origin,"username":"second","password":"fixture"}),
        )
        .await
        .unwrap();
    let other = &identity["root"]["id"];
    let card = core
        .dispatch("kikoeru:listWorks", json!({"rootId":other}))
        .await
        .unwrap();
    let files = core
        .dispatch("kikoeru:getTracks", json!({"rootId":other,"workId":42}))
        .await
        .unwrap();
    let same_name = track(&files["mediaFiles"][0], &card["items"][0]);
    assert_eq!(same_name["relativePath"], a["relativePath"]);
    assert_ne!(same_name["workId"], a["workId"]);
    let selected = p.send(set(7, &[same_name.clone(), a.clone()])).await;
    assert_eq!(single(&selected, "load")["positionMs"], 0);
    p.send(p.event("playing", 2250)).await;
    let edited = p
        .send(json!({"op":"update","tracks":[a,same_name],
        "index":0,"revision":8,"repeatMode":"off"}))
        .await;
    assert_eq!(state(&edited)["index"], 1);
    assert_eq!(state(&edited)["positionMs"], 2250);
    assert_eq!(state(&edited)["id"], state(&selected)["id"]);
    ignored(p.send(json!({"op":"revalidate"})).await);
    let denied = p.send(json!({"op":"previous"})).await;
    assert_eq!(state(&denied)["code"], "permission");
    single(&denied, "stop");
    assert!(p.engine.routes.is_empty());
    let saved = core
        .dispatch("playback:getState", same_name["url"].clone())
        .await
        .unwrap();
    assert_eq!(saved["positionMs"], 2250);
    second.abort();
    server.abort();
}

#[tokio::test]
async fn native_clock_uses_exact_wire_fields_and_only_one_sink() {
    use std::sync::Mutex;
    let mut p = Player::new().await;
    p.send(set(7, &p.tracks[..2])).await;
    p.send(p.event("playing", 0)).await;
    let raw = p.event("time", 375);
    let event = DecoderEvent::deserialize(&raw["payload"]).unwrap();
    let DecoderUpdate::Sample(sample) = p
        .engine
        .ingest_decoder(&p.core, &event, false, false)
        .await
        .unwrap()
    else {
        panic!("foreground tick constructed a full transition")
    };
    let expected = json!({"revision":7, "id":1, "serial":1, "index":0, "queueLength":2,
        "phase":"playing", "autoplay":true, "positionMs":375, "durationMs":10000, "bufferedMs":10000,
        "volume":0.75, "canNext":true, "canPrevious":false, "sequence":9});
    let sample = sample.numbered(9);
    assert_eq!(sample.into_value(), expected);
    let captured = Arc::new(Mutex::new(Vec::new()));
    let legacy = captured.clone();
    p.core.events(move |channel, data| {
        assert_eq!(channel, "audio:state");
        legacy.lock().unwrap().push(data);
    });
    p.core.emit_playback_sample(sample);
    let direct = captured.clone();
    p.core
        .playback_samples(move |s| direct.lock().unwrap().push(s.into_value()));
    p.core.emit_playback_sample(sample);
    assert_eq!(*captured.lock().unwrap(), [expected.clone(), expected]);

    let DecoderUpdate::Transition(hidden) = p
        .engine
        .ingest_decoder(&p.core, &event, false, true)
        .await
        .unwrap()
    else {
        panic!("hidden sample escaped to renderer")
    };
    ignored(hidden);
    p.send(json!({"op":"next"})).await;
    let DecoderUpdate::Transition(stale) = p
        .engine
        .ingest_decoder(&p.core, &event, false, false)
        .await
        .unwrap()
    else {
        panic!("stale tick published after skip")
    };
    ignored(stale);
}

#[tokio::test]
async fn queue_labels_keep_exact_titles_across_path_styles_and_custom_edits() {
    let p = Player::new().await;
    for (path, title) in [
        ("海/01.声.ogg", "01.声"),
        ("目录\\flac\\雨の日.FLAC", "雨の日"),
        ("a/hidden.wav", "a/hidden.wav"),
        ("a/track.ogg", "播放列表中的标题"),
        ("aaa", "aaa"),
        ("folder/.wav", ".wav"),
        ("folder/01.mp3", ""),
    ] {
        let mut row = p.tracks[0].clone();
        row["relativePath"] = json!(path);
        row["title"] = json!(title);
        let queue = Queue::parse(&p.core, set(1, &[row]), None).unwrap();
        assert_eq!(queue.current().unwrap().title(), title);
    }
}

#[tokio::test]
async fn refreshed_stream_is_rebound_on_resume_without_restarting_live_audio() {
    use axum::{
        http::{header, StatusCode},
        routing::get,
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    let mut p = Player::new().await;
    let generation = Arc::new(AtomicUsize::new(0));
    let current = generation.clone();
    let site=Router::new()
        .route("/api/health",get(||async{"OK"}))
        .route("/api/works",get(||async{Json(json!({"works":[{"id":42}]}))}))
        .route("/api/tracks/42",get(move ||{
            let path=format!("/api/media/{}.mp3",current.load(Ordering::SeqCst));
            async move {Json(json!([{"title":"rain.mp3","type":"audio","duration":10,"hash":"rain","mediaStreamUrl":path}]))}
        }))
        .route("/api/media/0.mp3", get(||async{StatusCode::FORBIDDEN}))
        .route("/api/media/1.mp3", get(||async{(StatusCode::PARTIAL_CONTENT,[(header::CONTENT_RANGE,"bytes 0-7/8"),(header::CONTENT_TYPE,"audio/mpeg")],"newtrack")}));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, site).await.unwrap() });
    let core = p.core.clone();
    let root = core
        .dispatch("kikoeru:connect", json!({"serverUrl":base}))
        .await
        .unwrap()["root"]["id"]
        .clone();
    let work = &core
        .dispatch("kikoeru:listWorks", json!({"rootId":root}))
        .await
        .unwrap()["items"][0];
    let fetch = || core.dispatch("kikoeru:getTracks", json!({"rootId":root,"workId":42}));
    let a = track(&fetch().await.unwrap()["mediaFiles"][0], work);
    generation.store(1, Ordering::SeqCst);
    let b = track(&fetch().await.unwrap()["mediaFiles"][0], work);
    assert_ne!(a["url"], b["url"]);
    for (round, full) in [false, true].into_iter().enumerate() {
        let revision = (round as u64) * 2 + 1;
        let start = single(
            &p.send(set(revision, std::slice::from_ref(&a))).await,
            "load",
        );
        p.send(p.event("playing", 3500)).await;
        if full {
            p.send(json!({"op":"pause"})).await;
        }
        let change = if full {
            let mut request = set(revision + 1, std::slice::from_ref(&b));
            request["op"] = json!("update");
            request
        } else {
            edit(revision, json!({"refresh":[[0,b]]}))
        };
        let refreshed = p.send(change).await;
        assert!(refreshed.commands.is_empty());
        assert_eq!(state(&refreshed)["id"], start["id"]);
        if !full {
            p.send(json!({"op":"pause"})).await;
        }
        let stale = p.event("error", 4000);
        let renewed = single(&p.send(json!({"op":"play"})).await, "load");
        assert_eq!(renewed["positionMs"], 3500);
        assert_ne!(renewed["id"], start["id"]);
        assert_ne!(renewed["url"], start["url"]);
        ignored(p.send(stale).await);
        let request = |url: &Value| {
            core.http
                .get(url.as_str().unwrap())
                .header(header::RANGE, "bytes=0-7")
                .send()
        };
        assert_eq!(
            request(&start["url"]).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            request(&renewed["url"])
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap(),
            "newtrack"
        );
        p.send(p.event("playing", 3500)).await;
        p.send(json!({"op":"pause"})).await;
        single(&p.send(json!({"op":"play"})).await, "play");
        p.send(json!({"op":"stop"})).await;
    }
    server.abort();
}

async fn history(core: &Arc<Core>, work: &Value, head_only: bool) -> Value {
    core.dispatch(
        "playback:queueHistory",
        json!({"op":"read","workId":work,"headOnly":head_only}),
    )
    .await
    .unwrap()["saved"]
        .take()
}

#[tokio::test]
async fn remote_actions_are_distinct_from_automatic_advancement() {
    let mut p = Player::new().await;
    p.send(set(1, &p.tracks[..2])).await;
    let automatic = p.send(p.event("ended", 10000)).await;
    assert_eq!(state(&automatic)["index"], 1);
    assert!(!automatic.network_retry);
    assert!(state(&automatic).get("remoteControl").is_none());
    let mut event = p.event("remote", 0);
    event["payload"]["action"] = json!("previous");
    let manual = p.send(event).await;
    assert_eq!(state(&manual)["index"], 0);
    assert_eq!(state(&manual)["remoteControl"], true);
    let snapshot = p.send(json!({"op":"snapshot"})).await;
    assert!(state(&snapshot).get("remoteControl").is_none());
    let interruption = p.send(p.event("paused", 1200)).await;
    assert_eq!(state(&interruption)["remoteControl"], true);
    p.send(json!({"op":"play"})).await;
    p.send(json!({"op":"pause"})).await;
    let ack = p.send(p.event("paused", 1400)).await;
    assert!(state(&ack).get("remoteControl").is_none());
}

#[tokio::test]
async fn only_a_confirmed_decoder_start_moves_the_resume_cursor() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"natural"});
    p.send(start).await;
    assert!(history(&p.core, &work, true).await.is_null());
    p.send(p.event("playing", 0)).await;
    let original = history(&p.core, &work, true).await;
    assert!(original["track"].is_string());
    p.send(json!({"op":"next"})).await;
    let mut failure = p.event("error", 0);
    failure["payload"]["code"] = json!("network");
    p.send(failure).await;
    p.send(json!({"op":"pause"})).await;
    assert_eq!(history(&p.core, &work, true).await, original);
    p.send(json!({"op":"play"})).await;
    p.send(p.event("playing", 0)).await;
    assert_ne!(
        history(&p.core, &work, true).await["track"],
        original["track"]
    );
}

#[tokio::test]
async fn retrying_an_unavailable_initial_track_retains_pending_queue_history() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let path = p._tmp.path().join("music/01.wav");
    let offline = path.with_extension("offline");
    fs::rename(&path, &offline).unwrap();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"manual"});
    let denied = p.send(start).await;
    assert_eq!(state(&denied)["code"], "permission");
    assert!(history(&p.core, &work, false).await.is_null());
    fs::rename(&offline, &path).unwrap();
    single(&p.send(json!({"op":"play"})).await, "load");
    assert!(history(&p.core, &work, false).await.is_null());
    p.send(p.event("playing", 0)).await;
    let saved = history(&p.core, &work, false).await;
    assert_eq!(saved["manual"], json!(["0:audio:01.wav", "0:audio:02.mp3"]));
    assert_eq!(saved["track"], saved["manual"][0]);
}

#[tokio::test]
async fn access_failure_keeps_edits_pending_and_file_tree_retries_temporary() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"natural"});
    p.send(start).await;
    p.send(p.event("playing", 2300)).await;
    let original = history(&p.core, &work, false).await;
    let mut failure = p.event("error", 2300);
    failure["payload"]["code"] = json!("permission");
    p.send(failure).await;

    // A revoked decoder must not publish edits until an authorized start.
    p.send(edit(1, json!({"move":[0,1], "history":{"kind":"manual"}})))
        .await;
    assert_eq!(history(&p.core, &work, false).await, original);
    p.send(json!({"op":"play"})).await;
    p.send(p.event("playing", 2400)).await;
    let saved = history(&p.core, &work, false).await;
    assert_eq!(saved["manual"][1], original["track"]);

    let path = p._tmp.path().join("music/02.mp3");
    let offline = path.with_extension("offline");
    fs::rename(&path, &offline).unwrap();
    let denied = p.send(json!({"op":"previous"})).await;
    assert_eq!(state(&denied)["code"], "permission");
    p.send(edit(2, json!({"history":{"kind":"fileTree"}})))
        .await;
    let snapshot = p.send(json!({"op":"snapshot"})).await;
    assert_eq!(state(&snapshot)["fromFileTree"], true);
    assert_eq!(history(&p.core, &work, false).await, saved);
    fs::rename(&offline, &path).unwrap();
    p.send(json!({"op":"play"})).await;
    assert_eq!(history(&p.core, &work, false).await, saved);
    p.send(p.event("playing", 0)).await;
    let resumed = history(&p.core, &work, false).await;
    assert_eq!(resumed["track"], saved["manual"][0]);
    assert_eq!(resumed["manual"], saved["manual"]);
}

#[tokio::test]
async fn file_tree_advances_only_the_confirmed_track_across_restart() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"shuffled","manual":["0:audio:02.mp3","0:audio:01.wav"]});
    start["repeatMode"] = json!("all");
    p.send(start).await;
    p.send(p.event("playing", 4100)).await;
    let mut expected = history(&p.core, &work, false).await;
    let mut folder = set(2, &p.tracks[1..2]);
    folder["history"] = json!({"kind":"fileTree"});
    p.send(folder).await;
    p.send(p.event("ready", 0)).await;
    assert_eq!(history(&p.core, &work, false).await, expected);
    p.send(p.event("playing", 6800)).await;
    p.send(p.event("paused", 6900)).await;
    p.send(json!({"op":"stop"})).await;
    expected["track"] = json!("0:audio:02.mp3");
    let reopened = Core::open(p._tmp.path().join("state")).unwrap();
    assert_eq!(history(&reopened, &work, false).await, expected);
    assert_eq!(p.saved(0).await["positionMs"], 4100);
    assert_eq!(p.saved(1).await["positionMs"], 6900);
}

#[tokio::test]
async fn one_off_folder_resume_is_skipped_after_the_first_pass_in_background() {
    let mut p = Player::new().await;
    p.tracks[2] = p.tracks[0].clone();
    p.tracks[2]["occurrence"] = json!(1);
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[1..]);
    start["history"] = json!({"kind":"manual"});
    start["repeatMode"] = json!("all");
    p.send(start).await;
    p.send(p.event("playing", 0)).await;
    let mut expected = history(&p.core, &work, false).await;
    let mut resume = set(2, &p.tracks);
    resume["history"] = json!({"kind":"oneOff","index":0});
    resume["repeatMode"] = json!("all");
    p.send(resume).await;
    assert_eq!(
        state(&p.send(json!({"op":"snapshot"})).await)["oneOffIndex"],
        0
    );
    p.send(p.event("playing", 0)).await;
    expected["track"] = json!("0:audio:01.wav");
    assert_eq!(history(&p.core, &work, false).await, expected);
    for index in [1, 2, 1] {
        assert_eq!(
            state(&p.send(p.event("ended", 10000)).await)["index"],
            index
        );
        assert_eq!(history(&p.core, &work, false).await, expected);
        p.send(p.event("playing", 0)).await;
        expected["track"] = expected["manual"][index - 1].clone();
        assert_eq!(history(&p.core, &work, false).await, expected);
    }
    assert_eq!(state(&p.send(json!({"op":"previous"})).await)["index"], 2);
}

#[tokio::test]
async fn order_is_durable_and_background_skips_never_touch_order_storage() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"natural"});
    p.send(start).await;
    p.send(p.event("playing", 0)).await;
    let mut moved = edit(1, json!({"move":[0,1]}));
    moved["history"] = json!({"kind":"manual"});
    let changed = p.send(moved).await;
    assert_eq!(state(&changed)["index"], 1);
    let keys: Vec<String> = p.tracks[..2]
        .iter()
        .map(|x| format!("0:audio:{}", x["relativePath"].as_str().unwrap()))
        .collect();
    let manual = json!([keys[1], keys[0]]);
    let mut shuffle = edit(2, json!({"order":[1,0]}));
    shuffle["history"] = json!({"kind":"shuffled","manual":manual});
    p.send(shuffle).await;
    assert_eq!(
        history(&p.core, &work, false).await,
        json!({
            "track":keys[0],"repeatMode":"off","manual":manual,"shuffled":keys
        })
    );
    // Catch an accidental layout rewrite even if its contents are identical.
    p.core.store.lock().unwrap().execute_batch(
        "CREATE TEMP TRIGGER no_order_inserts BEFORE INSERT ON queue_orders BEGIN SELECT RAISE(ABORT,'rewrite'); END;
         CREATE TEMP TRIGGER no_order_updates BEFORE UPDATE ON queue_orders BEGIN SELECT RAISE(ABORT,'rewrite'); END;
         CREATE TEMP TRIGGER no_order_deletes BEFORE DELETE ON queue_orders BEGIN SELECT RAISE(ABORT,'rewrite'); END;"
    ).unwrap();
    let mut repeat = edit(3, json!({}));
    repeat["history"] = json!({"kind":"cursor"});
    repeat["repeatMode"] = json!("all");
    p.send(repeat).await;
    let ended = DecoderEvent::deserialize(&p.event("ended", 10000)["payload"]).unwrap();
    p.engine
        .apply_decoder(&p.core, &ended, false, true)
        .await
        .unwrap();
    p.send(p.event("playing", 0)).await;
    assert_eq!(
        history(&p.core, &work, true).await,
        json!({"track":keys[1],"repeatMode":"all"})
    );
    p.send(json!({"op":"select","index":0})).await;
    p.send(p.event("playing", 0)).await;
    assert_eq!(history(&p.core, &work, true).await["track"], keys[0]);
    let mut remote = p.event("remote", 0);
    remote["payload"]["action"] = json!("next");
    p.send(remote).await;
    p.send(p.event("playing", 0)).await;
    p.send(json!({"op":"stop"})).await;
    let reopened = Core::open(p._tmp.path().join("state")).unwrap();
    assert_eq!(
        history(&reopened, &work, false).await,
        json!({
            "track":keys[1],"repeatMode":"all","manual":manual,"shuffled":keys
        })
    );
}

#[tokio::test]
async fn legacy_link_refresh_keeps_manual_and_temporary_queues_separate() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"manual"});
    p.send(start).await;
    let mut refresh = set(2, &p.tracks[..2]);
    refresh["op"] = json!("update");
    p.send(refresh.clone()).await;
    p.send(json!({"op":"next"})).await;
    p.send(p.event("playing", 0)).await;
    let saved = history(&p.core, &work, false).await;
    assert_eq!(saved["track"], saved["manual"][1]);
    let mut selection = set(3, &p.tracks[..2]);
    selection["history"] = json!({"kind":"selection"});
    p.send(selection).await;
    refresh["revision"] = json!(4);
    p.send(refresh).await;
    assert_eq!(
        state(&p.send(json!({"op":"snapshot"})).await)["temporary"],
        true
    );
    assert_eq!(history(&p.core, &work, false).await, saved);
}

#[tokio::test]
async fn file_tree_selection_survives_lock_screen_skip_and_link_refresh() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut selection = set(1, &p.tracks[..2]);
    selection["history"] = json!({"kind":"fileTree"});
    p.send(selection).await;
    p.send(json!({"op":"next"})).await;
    let mut refresh = set(2, &p.tracks[..2]);
    refresh["op"] = json!("update");
    p.send(refresh).await;
    let snapshot = p.send(json!({"op":"snapshot"})).await;
    assert_eq!(state(&snapshot)["temporary"], true);
    assert_eq!(state(&snapshot)["fromFileTree"], true);
    assert_eq!(state(&snapshot)["index"], 1);
    assert!(history(&p.core, &work, false).await.is_null());
    p.send(p.event("playing", 0)).await;
    assert_eq!(
        history(&p.core, &work, false).await,
        json!({"track":"0:audio:02.mp3","repeatMode":"off"})
    );
    let mut next = set(3, &p.tracks[..2]);
    next["history"] = json!({"kind":"selection"});
    p.send(next).await;
    assert!(state(&p.send(json!({"op":"snapshot"})).await)["fromFileTree"].is_null());
}

#[tokio::test]
async fn temporary_selection_does_not_replace_durable_queue_even_after_ui_restart() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut start = set(1, &p.tracks[..2]);
    start["history"] = json!({"kind":"manual"});
    p.send(start).await;
    p.send(p.event("playing", 0)).await;
    let saved = history(&p.core, &work, false).await;
    assert!(saved["manual"].is_array());
    let mut selection = set(2, &p.tracks[..2]);
    selection["history"] = json!({"kind":"selection"});
    p.send(selection).await;
    p.send(json!({"op":"next"})).await;
    assert_eq!(
        state(&p.send(json!({"op":"snapshot"})).await)["temporary"],
        true
    );
    p.send(json!({"op":"stop"})).await;
    assert_eq!(history(&p.core, &work, false).await, saved);
}

#[tokio::test]
async fn queue_import_is_atomic_and_file_keys_exclude_active_urls() {
    let p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let save = json!({"op":"save","scope":"","workId":work,"track":"1:audio:雨/第一章.wav","repeatMode":"one",
        "order":{"manual":["1:audio:雨/第一章.wav","0:audio:雨/第一章.wav"]},"import":true});
    let write = |input| p.core.dispatch("playback:queueHistory", input);
    assert_eq!(write(save.clone()).await.unwrap(), true);
    let before = history(&p.core, &work, false).await;
    assert_eq!(before["track"], save["track"]);
    assert_eq!(before["manual"], save["order"]["manual"]);
    let mut late = save.clone();
    late["track"] = json!("0:audio:雨/第一章.wav");
    assert_eq!(write(late.clone()).await.unwrap(), false);
    late["import"] = json!(false);
    for k in [
        "0:audio:https://private.invalid/x",
        "0:audio:/abs.wav",
        "0:audio:C:\\music",
        "0:audio:",
        "0:image:cover.jpg",
    ] {
        let mut invalid = late.clone();
        invalid["order"]["manual"][1] = json!(k);
        assert!(write(invalid).await.is_err());
    }
    assert_eq!(history(&p.core, &work, false).await, before);
    {
        p.core.store.lock().unwrap().execute_batch("CREATE TEMP TRIGGER block_update BEFORE UPDATE ON queue_orders BEGIN SELECT RAISE(ABORT,'cannot write'); END;").unwrap();
    }
    late["order"]["manual"] = json!(["0:audio:other.wav"]);
    assert!(write(late).await.is_err());
    assert_eq!(history(&p.core, &work, false).await, before);
    write(json!({"op":"forget","workId":work,"scope":""}))
        .await
        .unwrap();
    assert!(history(&p.core, &work, false).await.is_null());
    assert_eq!(
        p.core
            .store
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM queue_orders", [], |r| r
                .get::<_, usize>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn queue_cursor_cannot_cross_a_changed_server_scope() {
    let p = Player::new().await;
    let root = {
        let db = p.core.db.lock().unwrap();
        db.execute("INSERT INTO library_roots(type,path,name,updated_at) VALUES('kikoeru','https://a.invalid','demo','')",[]).unwrap();
        db.last_insert_rowid()
    };
    let id = json!(format!("kikoeru:root-{root}:1"));
    let request = |args| p.core.dispatch("playback:queueHistory", args);
    let scope = request(json!({"op":"read","workId":id})).await.unwrap()["scope"].clone();
    let save = json!({"op":"save","workId":id,"scope":scope,"order":{},"track":"0:audio:first.wav","repeatMode":"off"});
    assert_eq!(request(save.clone()).await.unwrap(), true);
    let cursor = json!({"op":"save","workId":id,"scope":scope,"track":"0:audio:MP3/1.mp3",
        "trackOnly":true,"repeatMode":"one"});
    assert_eq!(request(cursor.clone()).await.unwrap(), true);
    assert_eq!(
        history(&p.core, &id, false).await,
        json!({"track":"0:audio:MP3/1.mp3","repeatMode":"off"})
    );
    p.core
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE library_roots SET path='https://other.invalid' WHERE id=?",
            [root],
        )
        .unwrap();
    assert!(request(save).await.is_err());
    assert!(request(cursor).await.is_err());
    assert!(history(&p.core, &id, false).await.is_null());
}

#[tokio::test]
async fn offline_edits_update_the_saved_order_without_restarting_the_decoder() {
    let mut p = Player::new().await;
    let work = p.tracks[0]["workId"].clone();
    let mut setup = set(1, &p.tracks[..2]);
    setup["history"] = json!({"kind":"natural"});
    p.send(setup).await;
    p.send(p.event("playing", 2900)).await;
    for _ in 0..2 {
        let mut failure = p.event("error", 2900);
        failure["payload"]["code"] = json!("network");
        p.send(failure).await;
    }
    let mut update = edit(1, json!({"move":[1,0]}));
    update["history"] = json!({"kind":"manual"});
    let changed = p.send(update).await;
    assert!(changed.commands.is_empty());
    assert_eq!(state(&changed)["phase"], "error");
    let saved = history(&p.core, &work, false).await;
    assert_eq!(saved["manual"][1], saved["track"]);
    assert_eq!(saved["manual"].as_array().unwrap().len(), 2);
    let resumed = p.send(json!({"op":"recover"})).await;
    assert_eq!(single(&resumed, "load")["positionMs"], 2900);
    assert_eq!(history(&p.core, &work, false).await, saved);
}

#[tokio::test]
async fn ambiguous_legacy_account_history_is_left_unclaimed() {
    let p = Player::new().await;
    let root = {
        let db = p.core.db.lock().unwrap();
        db.execute("INSERT INTO library_roots(type,path,name,updated_at) VALUES('kikoeru','https://history.invalid','demo','')",[]).unwrap();
        db.last_insert_rowid()
    };
    let work = format!("kikoeru:root-{root}:1");
    let scope = crate::kikoeru::queue_scope(&p.core, &work).unwrap();
    let request = json!({"op":"save","workId":work,"scope":scope,"order":{},"import":true,"repeatMode":"off","track":"0:audio:a.wav"});
    let migrate = || p.core.dispatch("playback:queueHistory", request.clone());
    assert_eq!(migrate().await.unwrap(), false);
    for account in ["another-account", &scope] {
        p.core
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO kikoeru_resources(scope,digest,work_id) VALUES(?1,x'01',?2)",
                rusqlite::params![account, work],
            )
            .unwrap();
        assert_eq!(migrate().await.unwrap(), false);
    }
    assert!(history(&p.core, &json!(work), false).await.is_null());
    p.core
        .db
        .lock()
        .unwrap()
        .execute(
            "DELETE FROM kikoeru_resources WHERE scope='another-account'",
            [],
        )
        .unwrap();
    assert_eq!(migrate().await.unwrap(), true);
}

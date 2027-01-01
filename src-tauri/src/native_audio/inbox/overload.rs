// Drive the same FIFO and engine as the host, without invoking the platform decoder.
use super::*;
use kuma_core::{library, Core};
use serde_json::json;

const FULL: usize = LIMIT - REQUESTS;

struct Player {
    inbox: Inbox,
    engine: Engine,
    core: Arc<Core>,
    url: Value,
    _dir: tempfile::TempDir,
}

impl Player {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().join("profile")).unwrap();
        core.start_media().await.unwrap();
        let album = dir.path().canonicalize().unwrap().join("album");
        std::fs::create_dir(&album).unwrap();
        std::fs::write(album.join("song.wav"), b"test").unwrap();
        library::allow_scan(&core, &album).unwrap();
        let scan = core
            .dispatch(
                "library:scan",
                json!({"rootPath":album,"workDirectoryDepth":0}),
            )
            .await
            .unwrap();
        let id = &scan["works"][0]["id"];
        let files = core
            .dispatch("library:workFiles", id.clone())
            .await
            .unwrap();
        let url = files["mediaFiles"][0]["url"].clone();
        let track =
            json!({"workId":id,"type":"audio","relativePath":"song.wav","url":url,"sizeBytes":4});
        let mut engine = Engine::default();
        let start = engine
            .apply(
                &core,
                json!({
                    "op":"set","revision":1,"index":0,"tracks":[track,track],
                    "autoplay":true,"repeatMode":"off","volume":1.0
                }),
                false,
            )
            .await
            .unwrap();
        assert_eq!(start.commands[0]["id"], 1);
        Self {
            inbox: Inbox::new(),
            engine,
            core,
            url,
            _dir: dir,
        }
    }

    fn callback(&self, kind: &str, serial: u64) {
        let remote = matches!(kind, "play" | "next" | "stop" | "seek");
        let position = match kind {
            "seeked" => 1250,
            "waiting" => 0,
            _ => 2500,
        };
        let event = json!({
            "id":1,"serial":serial,"event":if remote {"remote"} else {kind},
            "action":remote.then_some(kind),"positionMs":position,"durationMs":10000
        });
        self.inbox.decoder(serde_json::from_value(event).unwrap());
    }

    fn fill(&self, count: usize, kind: &str, serial: u64) {
        for _ in 0..count {
            self.callback(kind, serial);
        }
    }

    async fn request(&self, op: &str) {
        let (tx, _) = oneshot::channel();
        self.inbox
            .request(json!({"op":op,"revision":1,"positionMs":1200}), true, tx)
            .await
            .unwrap();
    }

    async fn consume(&mut self, limit: usize) -> (Value, usize) {
        let n = self.inbox.queue.lock().unwrap().len().min(limit);
        let mut stops = 0;
        for _ in 0..n {
            let result = match self.inbox.recv(&self.engine).await {
                Message::Request { action, .. } => {
                    self.engine.apply(&self.core, action, false).await.unwrap()
                }
                Message::HeadphonesRemoved => {
                    self.engine.headphones_removed(&self.core).await.unwrap()
                }
                Message::Decoder(e) => {
                    let result = self
                        .engine
                        .apply_decoder(&self.core, &e, false, false)
                        .await
                        .unwrap();
                    if let Some(s) = &result.state {
                        let failure = super::super::decoder_failure(e.error_code(), s);
                        if s["phase"] == "stopped" {
                            assert_eq!(failure, None);
                        } else if s["phase"] == "error" {
                            assert_eq!(failure, s["code"].as_str());
                        }
                    }
                    result
                }
            };
            stops += result.commands.iter().filter(|c| c["op"] == "stop").count();
        }
        let state = self
            .engine
            .apply(&self.core, json!({"op":"snapshot"}), false)
            .await
            .unwrap()
            .state
            .unwrap();
        (state, stops)
    }

    async fn saved(&self) -> Value {
        self.core
            .dispatch("playback:getState", self.url.clone())
            .await
            .unwrap()["positionMs"]
            .clone()
    }
}

#[tokio::test]
async fn unplug_is_ordered_after_network_failure_and_before_recovery() {
    let mut p = Player::new().await;
    p.callback("playing", 1);
    for id in 1..=2 {
        p.inbox.decoder(
            serde_json::from_value(json!({
                "id":id, "serial":id, "event":"error", "code":"network"
            }))
            .unwrap(),
        );
    }
    p.inbox.headphones_removed();
    p.request("recover").await;
    p.request("play").await;
    let (state, stops) = p.consume(5).await;
    assert_eq!(stops, 1);
    assert_eq!(state["phase"], "error");
    assert_eq!(state["autoplay"], false);
    assert_eq!(state["id"], 2);
    let (resumed, _) = p.consume(1).await;
    assert_eq!(resumed["id"], 3);
    assert_eq!(resumed["autoplay"], true);
    assert_eq!(resumed["positionMs"], 2500);
}

#[tokio::test]
async fn detached_decoder_after_pause_or_seek_must_reload_at_the_latest_position() {
    for (command, overflow) in [("pause", false), ("seek", false), ("pause", true)] {
        let mut p = Player::new().await;
        p.callback("playing", 1);
        p.request(command).await;
        p.consume(2).await;
        if overflow {
            p.fill(FULL, "waiting", 1);
        }
        // The native main loop failed and released this decoder before the
        // serial-2 command reached it. It cannot handle a bare play anymore.
        p.inbox.decoder(
            serde_json::from_value(json!({
                "id":1, "serial":1, "event":"error", "code":"network", "positionMs":8100
            }))
            .unwrap(),
        );
        let (mut state, _) = p.consume(LIMIT).await;
        if overflow {
            assert_eq!(state["phase"], "error");
            assert_eq!(state["code"], "other");
        }
        if command == "pause" {
            assert_eq!(state["autoplay"], false);
            p.request("recover").await;
            assert_eq!(p.consume(1).await.0["id"], 1);
            p.request("play").await;
            state = p.consume(1).await.0;
        }
        assert_eq!(state["id"], 2, "{command}, overflow={overflow}");
        assert_eq!(state["phase"], "loading");
        assert_eq!(
            state["positionMs"],
            if command == "pause" { 2500 } else { 1200 }
        );
    }
}

#[tokio::test]
async fn stop_survives_seeks_a_later_callback_and_a_partly_drained_queue() {
    for (before, drain) in [(FULL - 1, 0), (FULL, 0), (FULL, 1), (FULL, 2)] {
        let mut p = Player::new().await;
        p.fill(before, "seek", 1);
        if drain > 0 {
            p.callback("waiting", 1);
            p.consume(drain).await;
            if drain == 2 {
                p.callback("waiting", 1);
            }
        }
        p.callback("stop", 1);
        if before < FULL {
            p.callback("waiting", 1);
        }
        let (s, stops) = p.consume(LIMIT).await;
        assert_eq!(
            (s["phase"].as_str(), stops),
            (Some("stopped"), 1),
            "{before}/{drain}"
        );
        assert_eq!(s["queueLength"], 0);
        assert_eq!(s["autoplay"], false);
        assert!(s["code"].is_null());
    }
}

#[tokio::test]
async fn only_the_seek_ack_before_stop_advances_saved_progress() {
    for (ack_first, fallback) in [(true, false), (false, false), (true, true), (false, true)] {
        let mut p = Player::new().await;
        p.request("seek").await;
        p.consume(1).await;
        if fallback {
            // No pair of ordinary callbacks is available. The summary
            // itself must retain the order of the final two callbacks.
            p.fill(FULL - 1, "seeked", 1);
        } else {
            p.fill(FULL - 2, "play", 2);
            p.callback("waiting", 2);
        }
        for key in if ack_first {
            ["seeked", "stop"]
        } else {
            ["stop", "seeked"]
        } {
            p.callback(key, 2);
        }
        let (s, stops) = p.consume(LIMIT).await;
        assert_eq!(s["phase"], "stopped");
        assert_eq!(stops, 1);
        assert_eq!(p.saved().await, if ack_first { 1250 } else { 1200 });
    }
}

#[tokio::test]
async fn stale_stop_cannot_displace_an_outstanding_seek_ack() {
    let mut p = Player::new().await;
    p.request("seek").await;
    p.consume(1).await;
    p.request("pause").await;
    p.fill(FULL - 2, "waiting", 1);
    p.callback("seeked", 2);
    p.callback("stop", 2);
    let (s, stops) = p.consume(LIMIT).await;
    assert_eq!(s["phase"], "paused");
    assert_eq!(stops, 0);
    assert_eq!(p.saved().await, 1250);
    p.request("play").await;
    p.callback("playing", 4);
    p.callback("time", 4);
    assert_eq!(p.consume(LIMIT).await.0["positionMs"], 2500);
    p.callback("ended", 4);
    assert_eq!(p.consume(LIMIT).await.0["index"], 1);
}

#[tokio::test]
async fn overflow_cannot_move_a_lost_next_across_a_ui_pause() {
    for next_first in [true, false] {
        let mut p = Player::new().await;
        p.fill(FULL - 2, "play", 1);
        if next_first {
            p.callback("next", 1);
        }
        p.request("pause").await;
        if !next_first {
            p.callback("next", 1);
        }
        p.callback("waiting", 1);
        let (s, stops) = p.consume(LIMIT).await;
        assert_eq!(stops, usize::from(next_first));
        assert_eq!(s["code"].as_str(), next_first.then_some("other"));
        assert_eq!(s["phase"], "paused");
    }
}

#[tokio::test]
async fn a_stale_summary_cannot_preempt_current_playback() {
    let mut p = Player::new().await;
    p.request("pause").await;
    p.request("play").await;
    p.fill(FULL - 1, "waiting", 1);
    p.consume(2).await;
    p.callback("playing", 3);
    let (s, stops) = p.consume(LIMIT).await;
    assert_eq!(s["phase"], "playing");
    assert_eq!(stops, 0);
}

#[tokio::test]
async fn stale_loss_cannot_pull_a_late_stop_ahead_of_a_track_change() {
    let mut p = Player::new().await;
    p.request("pause").await;
    p.request("play").await;
    p.fill(FULL - 1, "waiting", 1);
    p.consume(2).await;
    p.callback("next", 3);
    p.callback("stop", 3);
    let (s, stops) = p.consume(LIMIT).await;
    assert_eq!(s["id"], 2);
    assert_eq!(s["index"], 1);
    assert_eq!(stops, 0);
}

#[tokio::test]
async fn saturated_old_stops_keep_the_one_current_stop() {
    let mut p = Player::new().await;
    p.request("pause").await;
    p.consume(1).await;
    p.fill(FULL, "stop", 1);
    p.callback("stop", 2);
    assert_eq!(p.consume(LIMIT).await.0["phase"], "stopped");
}

#[tokio::test]
async fn overflow_checks_permission_with_unchanged_progress() {
    let mut p = Player::new().await;
    p.fill(FULL, "waiting", 1);
    p.callback("play", 1);
    p.consume(FULL - 1).await;
    p.core
        .dispatch("library:clearRootIndex", json!({"rootId":1}))
        .await
        .unwrap();
    let (s, stops) = p.consume(LIMIT).await;
    assert_eq!(s["code"], "permission");
    assert_eq!(stops, 1);
}

#[tokio::test]
async fn pending_stop_lookahead_ends_at_a_request_or_another_load() {
    for barrier in ["snapshot", "foreign"] {
        let mut p = Player::new().await;
        p.fill(FULL + 1, "play", 1);
        p.consume(3).await;
        if barrier == "snapshot" {
            p.request("snapshot").await;
        } else {
            p.inbox.decoder(
                serde_json::from_value(json!({"event":"ready","id":2,"serial":2})).unwrap(),
            );
        }
        p.callback("stop", 1);
        let (s, stops) = p.consume(LIMIT).await;
        assert_eq!(s["phase"], "error");
        assert_eq!(stops, 1);
    }
}

#[tokio::test]
async fn discarded_transport_ack_keeps_its_newer_serial_and_wire_data_cannot_forge_overflow() {
    let mut p = Player::new().await;
    p.request("pause").await;
    p.consume(1).await;
    assert!(
        serde_json::from_value::<DecoderEvent>(json!({"event":"overflow","id":1,"serial":2}))
            .is_err()
    );
    p.inbox.decoder(
        serde_json::from_value(json!({
            "event":"error","id":1,"serial":1,"overflow":{"stop":2,"remote":2}
        }))
        .unwrap(),
    );
    p.consume(1).await;
    p.fill(FULL - 1, "waiting", 1);
    p.callback("paused", 2);
    p.callback("play", 1);
    let (s, stops) = p.consume(LIMIT).await;
    assert_eq!(s["code"], "other");
    assert_eq!(stops, 1);
}

#[tokio::test]
async fn all_request_slots_survive_the_capacity_limit_and_fragmented_runs() {
    for fragmented in [false, true] {
        let p = Player::new().await;
        let mut replies = Vec::new();
        if !fragmented {
            p.fill(FULL, "play", 1);
        }
        for n in 0..REQUESTS {
            if fragmented {
                p.callback("waiting", 1);
                p.callback("seeked", 1);
            }
            let (tx, rx) = oneshot::channel();
            p.inbox
                .request(json!({"op":"snapshot","n":n}), true, tx)
                .await
                .unwrap();
            replies.push(rx);
        }
        p.fill(LIMIT, "seeked", 1);
        assert_eq!(
            p.inbox.queue.lock().unwrap().len(),
            if fragmented { FULL } else { LIMIT }
        );
        let mut n = 0;
        while let Some(msg) = p.inbox.pop(&p.engine) {
            if let Message::Request {
                action, response, ..
            } = msg
            {
                assert_eq!(action["n"], n);
                response.send(Ok(action["n"].clone())).unwrap();
                n += 1;
            }
        }
        assert_eq!(n, REQUESTS);
        assert_eq!(p.inbox.requests.available_permits(), REQUESTS);
        for (index, reply) in replies.into_iter().enumerate() {
            assert_eq!(reply.await.unwrap().unwrap(), index);
        }
    }
}

//! Cargo's smoke test only. The production Windows host stays on WebView2.
//! Every OS tests real Engine commands and gateway lifetime. Windows also
//! sends those commands to a muted WinRT player on a private test thread.
use kuma_core::{library, playback::Engine, Core};
use serde_json::{json, Value};

#[cfg(windows)]
mod windows_output;

// Restrict the probe to the current gateway's WAV fixture. Neither URL nor
// system error messages belong in diagnostics. The gateway grants access.
#[derive(PartialEq)]
enum Command<'a> {
    Load(&'a str, i64, f64, bool),
    Play,
    Pause,
    Seek(i64),
    Volume(f64),
    Stop,
}

struct Session<'a> {
    gateway: &'a str,
    active: Option<u64>,
    serial: u64,
}

impl Session<'_> {
    fn accept<'a>(&mut self, frame: &'a Value) -> Option<Command<'a>> {
        let id = frame["id"].as_u64().filter(|id| *id > 0)?;
        let serial = frame["serial"].as_u64().filter(|s| *s > self.serial)?;
        let volume = || frame["volume"].as_f64().filter(|v| (0.0..=1.0).contains(v));
        // WinRT TimeSpan is signed and measured in 100-nanosecond units.
        let ticks = || {
            frame["positionMs"]
                .as_i64()?
                .checked_mul(10_000)
                .filter(|n| *n >= 0)
        };
        let command = match frame["op"].as_str()? {
            "load" => {
                let url = frame["url"].as_str()?;
                let grant = url.strip_prefix(self.gateway)?.strip_suffix("/file.wav")?;
                if grant.len() != 64
                    || !grant
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                {
                    return None;
                }
                Command::Load(url, ticks()?, volume()?, frame["autoplay"].as_bool()?)
            }
            _ if self.active != Some(id) => return None,
            "play" => Command::Play,
            "pause" => Command::Pause,
            "seek" => Command::Seek(ticks()?),
            "volume" => Command::Volume(volume()?),
            "stop" => Command::Stop,
            _ => return None,
        };
        self.active = (command != Command::Stop).then_some(id);
        self.serial = serial;
        Some(command)
    }
}

#[test]
fn rejects_invalid_or_stale_output_without_changing_the_session() {
    let gateway = "http://127.0.0.1:42110/kuma/0123456789abcdef0123456789abcdef/";
    let mut session = Session {
        gateway,
        active: None,
        serial: 0,
    };
    let route = format!("{gateway}{}/file.wav", "a".repeat(64));
    let mut load =
        json!({"op":"load","id":1,"serial":1,"autoplay":true,"volume":0.0,"positionMs":0});
    for url in [
        "file:///secret.wav".into(),
        route.replace("42110", "42111"),
        route.replace("127.0.0.1", "localhost"),
        route.replace("/file.", "/../file."),
        route.replace("wav", "mp4"),
        format!("{route}?x"),
    ] {
        load["url"] = json!(url);
        assert!(session.accept(&load).is_none());
    }
    load["url"] = json!(route);
    assert!(matches!(
        session.accept(&load),
        Some(Command::Load(_, 0, 0., true))
    ));
    assert!(session.accept(&load).is_none());
    for frame in [
        json!({"op":"pause","id":2,"serial":2}),
        json!({"op":"seek","id":1,"serial":2,"positionMs":-1}),
        json!({"op":"seek","id":1,"serial":2,"positionMs":i64::MAX}),
        json!({"op":"volume","id":1,"serial":2,"volume":1.5}),
    ] {
        assert!(session.accept(&frame).is_none());
    }
    assert!(session.accept(&json!({"op":"stop","id":1,"serial":2})) == Some(Command::Stop));
    assert!(session
        .accept(&json!({"op":"play","id":1,"serial":3}))
        .is_none());
}

fn silence() -> Vec<u8> {
    // Four seconds of 16-bit mono PCM at 16 kHz. No files or codecs needed.
    const N: u32 = 4 * 16_000 * 2;
    let mut bytes = b"RIFF".to_vec();
    bytes.extend((36 + N).to_le_bytes());
    bytes.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    bytes.extend(16_000u32.to_le_bytes());
    bytes.extend(32_000u32.to_le_bytes());
    bytes.extend(b"\x02\0\x10\0data");
    bytes.extend(N.to_le_bytes());
    bytes.resize(44 + N as usize, 0);
    bytes
}

#[test]
fn engine_output_and_route_lifetime() {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
        .block_on(exercise());
}

async fn exercise() {
    let root = tempfile::tempdir().unwrap();
    let core = Core::open(root.path().join("profile")).unwrap();
    core.start_media().await.unwrap();
    let album = root.path().canonicalize().unwrap().join("album");
    std::fs::create_dir(&album).unwrap();
    let wav = silence();
    std::fs::write(album.join("test.wav"), &wav).unwrap();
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
    let file = &files["mediaFiles"][0];
    let url = file["url"].as_str().unwrap();
    let track = json!({"url":url,"workId":id,"type":"audio","relativePath":"test.wav","sizeBytes":wav.len()});
    let prefix = url.rsplitn(3, '/').nth(2).unwrap();
    assert!(prefix.starts_with("http://127.0.0.1:"));
    let mut session = Session {
        gateway: &url[..=prefix.len()],
        active: None,
        serial: 0,
    };
    let mut engine = Engine::default();
    let mut route = String::new();
    #[cfg(windows)]
    let mut player = windows_output::Output::new();
    for request in [
        json!({"op":"set","revision":1,"index":0,"autoplay":false,"volume":0.0,
               "history":{"kind":"manual"},"repeatMode":"off","tracks":[track]}),
        json!({"op":"play","revision":1}),
        json!({"op":"pause","revision":1}),
        json!({"op":"seek","revision":1,"positionMs":1500}),
        json!({"op":"volume","revision":1,"volume":0.25}),
        json!({"op":"play","revision":1}),
        json!({"op":"stop"}),
    ] {
        let action = engine.apply(&core, request, false).await.unwrap();
        assert_eq!(action.commands.len(), 1);
        let frame = &action.commands[0];
        let command = session
            .accept(frame)
            .expect("unexpected decoder instruction");
        match &command {
            Command::Load(source, 0, 0., false) => {
                route = source.to_string();
                assert_eq!(core.media_stats()["nativeRoutes"], 1);
                let response = core.http.get(&route).send().await.ok().unwrap();
                assert!(response.bytes().await.ok().unwrap().as_ref() == wav);
                let before = core
                    .dispatch(
                        "playback:queueHistory",
                        json!({"op":"read","workId":id,"headOnly":false}),
                    )
                    .await
                    .unwrap();
                assert!(before["saved"].is_null());
            }
            Command::Stop => {
                assert_eq!(core.media_stats()["nativeRoutes"], 0);
                assert_eq!(
                    core.http.get(&route).send().await.ok().unwrap().status(),
                    404
                );
            }
            Command::Play | Command::Pause | Command::Seek(15_000_000) | Command::Volume(0.25) => {}
            _ => panic!("incorrect decoder instruction"),
        }
        #[cfg(windows)]
        let event = player.apply(command);
        // Only a decoder acknowledgement may commit the pending history.
        // Non-Windows hosts exercise the same protocol without a WinRT player.
        #[cfg(not(windows))]
        let event = match command {
            Command::Play => Some(json!({"event":"playing","durationMs":4000})),
            Command::Pause => Some(json!({"event":"paused"})),
            Command::Seek(ticks) => Some(json!({"event":"seeked","positionMs":ticks / 10_000})),
            _ => None,
        };
        if let Some(mut event) = event {
            event["id"] = frame["id"].clone();
            event["serial"] = frame["serial"].clone();
            let reply = engine
                .apply(&core, json!({"op":"event","payload":event}), false)
                .await
                .unwrap();
            assert!(reply.commands.is_empty());
            assert!(reply.state.is_some());
        }
    }
    assert!(session.active.is_none());
    let reopened = Core::open(core.data_dir.clone()).unwrap();
    let history = reopened
        .dispatch(
            "playback:queueHistory",
            json!({
                "op":"read","workId":id,"headOnly":false
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        history["saved"],
        json!({
            "track":"0:audio:test.wav", "repeatMode":"off", "manual":["0:audio:test.wav"]
        })
    );
}

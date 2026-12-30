//! Test-only WinRT output for the local WAV probe. The bounded waits run on
//! the probe thread, never on a renderer, Tauri thread or production actor.
use super::Command;
use serde_json::{json, Value};
use std::{
    marker::PhantomData,
    rc::Rc,
    time::{Duration, Instant},
};
use windows::{
    core::{Result, HSTRING},
    Foundation::{TimeSpan, Uri},
    Media::{
        Core::MediaSource,
        Playback::{MediaPlaybackState as State, MediaPlayer},
    },
    Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
};

// Keep initialization and teardown on one thread. Field order ensures all
// player objects have been closed and released before uninitializing WinRT.
struct Apartment(PhantomData<Rc<()>>);
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: Created only after successful RoInitialize on this thread.
        unsafe { RoUninitialize() }
    }
}

pub(super) struct Output {
    decoder: Option<Decoder>,
    _apartment: Apartment,
}

struct Decoder {
    player: MediaPlayer,
    source: MediaSource,
}

impl Drop for Decoder {
    fn drop(&mut self) {
        let _ = self.player.Pause();
        let _ = self.player.Close();
        let _ = self.source.Close();
    }
}

impl Output {
    pub(super) fn new() -> Self {
        // SAFETY: The test creates one apartment on its own calling thread.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.expect("WinRT initialization");
        Self {
            decoder: None,
            _apartment: Apartment(PhantomData),
        }
    }

    pub(super) fn apply(&mut self, command: Command<'_>) -> Option<Value> {
        // The OS description may include a private capability.
        self.run(command)
            .unwrap_or_else(|e| panic!("WinRT error {:#x}", e.code().0))
    }

    fn run(&mut self, command: Command<'_>) -> Result<Option<Value>> {
        if let Command::Load(route, position, volume, autoplay) = command {
            self.decoder = None;
            let uri = Uri::CreateUri(&HSTRING::from(route))?;
            let decoder = Decoder {
                source: MediaSource::CreateFromUri(&uri)?,
                player: MediaPlayer::new()?,
            };
            let player = &decoder.player;
            player.CommandManager()?.SetIsEnabled(false)?;
            player.SetAutoPlay(false)?;
            player.SetIsMuted(true)?;
            player.SetVolume(volume)?;
            player.SetSource(&decoder.source)?;
            let ready = decoder.wait("ready", |state, _| state == State::Paused)?;
            if position > 0 {
                decoder.seek(position)?;
            }
            self.decoder = Some(decoder);
            return if autoplay {
                self.run(Command::Play)
            } else {
                Ok(Some(ready))
            };
        }
        let decoder = self.decoder.as_ref().expect("missing WinRT session");
        let player = &decoder.player;
        match command {
            Command::Play => {
                assert!(player.IsMuted()?);
                let before = player.PlaybackSession()?.Position()?.Duration;
                player.Play()?;
                decoder
                    .wait("playing", |state, pos| {
                        state == State::Playing && pos > before + 300_000
                    })
                    .map(Some)
            }
            Command::Pause => {
                player.Pause()?;
                decoder
                    .wait("paused", |state, _| state == State::Paused)
                    .map(Some)
            }
            Command::Seek(position) => decoder.seek(position).map(Some),
            Command::Volume(value) => {
                player.SetVolume(value)?;
                assert!((player.Volume()? - value).abs() < 0.001);
                Ok(None)
            }
            Command::Stop => {
                self.decoder = None;
                Ok(None)
            }
            Command::Load(..) => unreachable!(),
        }
    }
}

impl Decoder {
    fn seek(&self, position: i64) -> Result<Value> {
        self.player
            .PlaybackSession()?
            .SetPosition(TimeSpan { Duration: position })?;
        self.wait("seeked", |_, pos| (pos - position).abs() < 500_000)
    }

    fn wait(&self, event: &str, ready: impl Fn(State, i64) -> bool) -> Result<Value> {
        let session = self.player.PlaybackSession()?;
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let position = session.Position()?.Duration;
            let duration = session.NaturalDuration()?.Duration;
            if duration > 0 && ready(session.PlaybackState()?, position) {
                assert_eq!(duration / 10_000, 4000);
                return Ok(
                    json!({"event":event,"positionMs":position/10_000,"durationMs":duration/10_000}),
                );
            }
            assert!(Instant::now() < deadline, "WinRT timeout awaiting {event}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

//! Native integration test. Available only with --features smoke, always using
//! a fresh profile and a self-contained, silent fixture.
use kuma_core::{library, Core};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager};

pub struct Fixture {
    root: PathBuf,
    temp: Mutex<Option<tempfile::TempDir>>,
}
impl Fixture {
    pub fn close(&self) {
        if let Ok(mut owned) = self.temp.lock() {
            owned.take();
        }
    }

    pub fn create() -> Result<(Arc<Core>, Self), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("测试音声");
        fs::create_dir(&root)?;
        let len = 16000u32 * 10;
        let mut wav = b"RIFF".to_vec();
        wav.extend((len + 36).to_le_bytes());
        wav.extend(b"WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00");
        wav.extend(8000u32.to_le_bytes());
        wav.extend(16000u32.to_le_bytes());
        wav.extend(b"\x02\x00\x10\x00data");
        wav.extend(len.to_le_bytes());
        wav.resize(44 + len as usize, 0);
        for name in ["01.wav", "02.wav"] {
            fs::write(root.join(name), &wav)?;
        }
        // The playback test seeks to 6s, inside the gap between the two cues.
        fs::write(
            root.join("01.srt"),
            "1\n00:00:00,000 --> 00:00:05,000\n测试字幕\n\n2\n00:00:07,000 --> 00:00:10,000\n结束",
        )?;
        fs::write(root.join("cover.png"), include_bytes!("../icons/icon.png"))?;
        fs::write(root.join("frame.png"), include_bytes!("../icons/icon.png"))?;
        fs::write(
            root.join("03.mp4"),
            include_bytes!("../../tests/e2e/fixtures/cache-test-video.mp4"),
        )?;
        #[cfg(target_os = "macos")]
        fs::write(
            root.join("04.mkv"),
            include_bytes!("../../tests/e2e/fixtures/tauri-h264-aac.mkv"),
        )?;
        Ok((
            Core::open(dir.path().join("profile"))?,
            Self {
                root,
                temp: Mutex::new(Some(dir)),
            },
        ))
    }
}
pub fn handle(app: &AppHandle, core: &Core, channel: &str, data: Value) -> Result<Value, String> {
    match channel {
        #[cfg(target_os = "macos")]
        "smoke:gallerySwipe" => {
            use tauri::Emitter;
            app.emit_to("main", "gallery:swipe", data)
                .map_err(super::message)?;
            Ok(Value::Null)
        }
        "smoke:fixture" => {
            let root = app.state::<Fixture>().root.clone();
            library::allow_scan(core, &root)?;
            Ok(json!(root))
        }
        "smoke:overlay" => {
            if let Some(w) = app.get_webview_window("subtitle") {
                return Ok(
                    json!({"shown":w.is_visible().unwrap_or(false),"width":w.inner_size().ok().map(|s|s.width)}),
                );
            }
            Ok(Value::Null)
        }
        "smoke:result" => {
            println!("KUMA_RESULT {}", data);
            let code = if data["ok"] == true { 0 } else { 1 };
            app.exit(code);
            Ok(Value::Null)
        }
        _ => Err("unknown test operation".into()),
    }
}

pub async fn close_and_reopen(app: &AppHandle) -> Result<Value, String> {
    use tokio::time::{sleep, Duration};
    let window = app
        .get_webview_window("main")
        .ok_or("main window missing")?;
    let tray = app.tray_by_id("player").is_some();
    window.close().map_err(super::message)?;
    for _ in 0..80 {
        if !window.is_visible().unwrap_or(true) {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    let hidden = !window.is_visible().map_err(super::message)?;
    super::reveal(app);
    for _ in 0..80 {
        if window.is_visible().unwrap_or(false) {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    Ok(json!({"hidden":hidden,"reopened":window.is_visible().map_err(super::message)?,"tray":tray}))
}

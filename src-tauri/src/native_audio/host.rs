//! Only mobile builds own a decoder and a running command consumer.
use super::sleep_timer::SleepTimer;
use super::{decoder_failure, inbox, ui_request, Message, Reply, UNAVAILABLE};
use inbox::Inbox;
use kuma_core::{
    playback::{DecoderEvent, DecoderUpdate, Engine},
    Core,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    OnceLock, Weak,
};
use tokio::sync::oneshot;

static COMMANDS: OnceLock<Inbox> = OnceLock::new();
static VISIBLE: AtomicBool = AtomicBool::new(true);
static FULL_QUEUES: AtomicUsize = AtomicUsize::new(0);
static QUEUE_EDITS: AtomicUsize = AtomicUsize::new(0);
static BACKGROUND_TICKS: AtomicUsize = AtomicUsize::new(0);

pub fn resource_snapshot(core: &Core) -> Value {
    let mut stats = core.media_stats();
    stats["fullQueues"] = json!(FULL_QUEUES.load(Ordering::Relaxed));
    stats["queueEdits"] = json!(QUEUE_EDITS.load(Ordering::Relaxed));
    stats["backgroundTicks"] = json!(BACKGROUND_TICKS.load(Ordering::Relaxed));
    stats
}

pub fn attach(core: Weak<Core>) {
    if COMMANDS.set(Inbox::new()).is_err() {
        return;
    }
    if let Some(owner) = core.upgrade() {
        owner.set_prefetch_policy(may_prefetch);
    }
    let Some(rx) = COMMANDS.get() else { return };
    tauri::async_runtime::spawn(async move {
        let _lifetime = inbox::Consumer(rx);
        let mut engine = Engine::default();
        let mut timer = SleepTimer::default();
        let mut sequence = 0u64;
        let mut retry = None;
        loop {
            let message = timer.recv(rx, &mut engine).await;
            let track_timer = engine.track_timer();
            let Some(core) = core.upgrade() else { break };
            let (op, reconnect) = match &message {
                Ok(Message::Request { action, .. }) => {
                    let op = action["op"].as_str().unwrap_or_default();
                    (op, op == "snapshot" && action["catalog"] == true)
                }
                Ok(Message::Decoder(_)) => ("event", false),
                #[cfg(any(target_os = "ios", test))]
                Ok(Message::HeadphonesRemoved) => ("headphonesRemoved", false),
                Err(_) => ("stop", false),
            };
            let snapshot = op == "snapshot";
            let queue_counter = match op {
                "edit" => Some(&QUEUE_EDITS),
                "update" | "set" => Some(&FULL_QUEUES),
                _ => None,
            };
            let replacing = matches!(op, "set" | "select");
            let recover = op == "recover";
            let (result, response, reply_only, decoder_error) = match message {
                Ok(Message::Request {
                    action,
                    response,
                    reply_only,
                    ..
                }) => (
                    engine.apply(&core, action, may_prefetch()).await,
                    Some(response),
                    reply_only,
                    None,
                ),
                #[cfg(any(target_os = "ios", test))]
                Ok(Message::HeadphonesRemoved) => {
                    (engine.headphones_removed(&core).await, None, false, None)
                }
                Err(deadline) => {
                    // Also wake WebView playback (video or an audio fallback).
                    core.emit("audio:sleepTimerExpired", json!(deadline));
                    let result = engine.apply(&core, json!({"op":"stop"}), false).await;
                    (result, None, false, None)
                }
                Ok(Message::Decoder(event)) => {
                    let hidden = !VISIBLE.load(Ordering::Relaxed);
                    if hidden && event.is_time() {
                        BACKGROUND_TICKS.fetch_add(1, Ordering::Relaxed);
                    }
                    let result = match engine
                        .ingest_decoder(&core, &event, may_prefetch(), hidden)
                        .await
                    {
                        Ok(DecoderUpdate::Sample(sample)) => {
                            sequence += 1;
                            core.emit_playback_sample(sample.numbered(sequence));
                            continue;
                        }
                        Ok(DecoderUpdate::Transition(out)) => Ok(out),
                        Err(e) => Err(e),
                    };
                    (result, None, false, event.error_code().map(str::to_owned))
                }
            };
            let reply = match result {
                Ok(transition) => {
                    let mut state = transition.state;
                    for instruction in transition.commands {
                        if output(&instruction).is_err() {
                            // A JNI/FFI handoff failed before a decoder could
                            // report an error. Terminate the session explicitly.
                            if let Ok(stopped) =
                                engine.apply(&core, json!({"op":"stop"}), false).await
                            {
                                for stop in stopped.commands {
                                    let _ = output(&stop);
                                }
                            }
                            if let Some(value) = &mut state {
                                value["phase"] = json!("error");
                                value["code"] = json!("other");
                            }
                            break;
                        }
                    }
                    if let Some(value) = &mut state {
                        if let Some(counter) = queue_counter {
                            counter.fetch_add(1, Ordering::Relaxed);
                        }
                        // Retain no metadata, URLs or decoder error descriptions.
                        // A successful sample from another track is not recovery.
                        if !snapshot {
                            let id = value["id"].as_u64();
                            let phase = value["phase"].as_str();
                            let failure = decoder_failure(decoder_error.as_deref(), value);
                            let event = match failure {
                                Some("network") if phase == Some("loading") => {
                                    retry = id;
                                    Some("retry")
                                }
                                Some("network") => Some("retry-failed"),
                                Some("unsupported" | "decode") => Some("decode-error"),
                                Some(_) => Some("source-error"),
                                None if recover && phase == Some("loading") && retry != id => {
                                    retry = id;
                                    Some("retry")
                                }
                                None if retry.is_some()
                                    && retry == id
                                    && phase == Some("playing") =>
                                {
                                    retry = None;
                                    Some("recovered")
                                }
                                _ => None,
                            };
                            if let Some(event) = event {
                                let _ = core.dispatch("diagnostics:record", json!(event)).await;
                            }
                        }
                        sequence += 1;
                        value["sequence"] = json!(sequence);
                        if reconnect {
                            value["catalog"] = engine.catalog_value();
                        }
                        // New clients fan out their reply locally. Keep event
                        // delivery for legacy clients, remote keys, native
                        // callbacks and internal permission changes.
                        if !snapshot && !reply_only {
                            let event = if response.is_some() {
                                value.clone()
                            } else {
                                value.take()
                            };
                            core.emit("audio:state", event);
                        }
                    }
                    Ok(state.unwrap_or_default())
                }
                Err(_) => {
                    if replacing {
                        // An invalid new queue cannot leave its predecessor
                        // playing without any visible pause/stop controls.
                        if let Ok(stopped) = engine.apply(&core, json!({"op":"stop"}), false).await
                        {
                            for stop in stopped.commands {
                                let _ = output(&stop);
                            }
                            if let Some(mut state) = stopped.state {
                                sequence += 1;
                                state["sequence"] = json!(sequence);
                                core.emit("audio:state", state);
                            }
                        }
                    }
                    Err("无法执行播放操作，请重新选择音轨。".into())
                }
            };
            if let Some(id) = track_timer {
                if engine.track_timer().is_none() {
                    core.emit("audio:sleepTrackCleared", json!(id));
                }
            }
            if let Some(reply_to) = response {
                let _ = reply_to.send(reply);
            }
        }
    });
}

pub async fn command(action: Value) -> Reply {
    if action["op"] == "visible" {
        VISIBLE.store(
            action["value"].as_bool().ok_or(UNAVAILABLE)?,
            Ordering::Relaxed,
        );
        return Ok(Value::Null);
    }
    let (action, reply_only) = ui_request(action)?;
    enqueue(action, reply_only).await
}

pub async fn revalidate() {
    let _ = enqueue(json!({"op":"revalidate"}), false).await;
}

#[cfg(target_os = "ios")]
pub fn headphones_removed() {
    if let Some(inbox) = COMMANDS.get() {
        inbox.headphones_removed();
    }
}

async fn enqueue(action: Value, reply_only: bool) -> Reply {
    let (tx, rx) = oneshot::channel();
    COMMANDS
        .get()
        .ok_or(UNAVAILABLE)?
        .request(action, reply_only, tx)
        .await?;
    rx.await.map_err(|_| UNAVAILABLE)?
}

pub fn receive(json: &str) {
    let Some(tx) = COMMANDS.get() else { return };
    if json.len() > 4096 {
        return;
    }
    let Ok(payload) = serde_json::from_str::<DecoderEvent>(json) else {
        return;
    };
    tx.decoder(payload);
}

#[cfg(target_os = "ios")]
type Decoder = extern "C" fn(*const std::ffi::c_char);
#[cfg(target_os = "ios")]
static DECODER: OnceLock<Decoder> = OnceLock::new();

// The host registers a process-lifetime function before entering Tauri. This
// keeps both Rust library outputs linkable independently of the Swift binary.
#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn kuma_register_native_audio(callback: Decoder) {
    let _ = DECODER.set(callback);
}

/// # Safety
/// Swift must pass a valid, NUL-terminated buffer for the duration of this call.
#[cfg(target_os = "ios")]
#[no_mangle]
pub unsafe extern "C" fn kuma_native_audio_event(data: *const std::ffi::c_char) {
    if !data.is_null() {
        // SAFETY: Swift supplies a NUL-terminated UTF-8 buffer for this call.
        // receive() parses into owned values before the callback returns.
        if let Ok(s) = unsafe { std::ffi::CStr::from_ptr(data) }.to_str() {
            receive(s);
        }
    }
}

fn may_prefetch() -> bool {
    #[cfg(target_os = "android")]
    {
        crate::android::may_prefetch()
    }
    #[cfg(target_os = "ios")]
    {
        crate::ios::may_prefetch()
    }
}

fn output(command: &Value) -> Result<(), String> {
    let data = command.to_string();
    #[cfg(target_os = "android")]
    {
        crate::android::audio_command(&data)
    }
    #[cfg(target_os = "ios")]
    {
        let buffer = std::ffi::CString::new(data).map_err(|_| UNAVAILABLE)?;
        let send = DECODER.get().ok_or(UNAVAILABLE)?;
        send(buffer.as_ptr());
        Ok(())
    }
}

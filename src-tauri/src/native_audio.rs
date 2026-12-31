//! There is one native transport per process. The UI, headset controls and
//! decoder callbacks all enter the same queue. Never await the WebView before
//! advancing a track, and never let the WebView synthesize decoder events.
use kuma_core::playback::{DecoderEvent, Engine};
use serde_json::Value;
use tokio::sync::{oneshot, OwnedSemaphorePermit};

#[cfg(mobile)]
mod host;
#[cfg(mobile)]
pub use host::*;

mod inbox;
mod sleep_timer;

type Reply = Result<Value, String>;
enum Message {
    Request {
        _slot: OwnedSemaphorePermit,
        action: Value,
        reply_only: bool,
        response: oneshot::Sender<Reply>,
    },
    Decoder(DecoderEvent),
    #[cfg(any(target_os = "ios", test))]
    HeadphonesRemoved,
}

const UNAVAILABLE: &str = "系统播放器暂时不可用。";

fn decoder_failure<'a>(raw: Option<&'a str>, state: &'a Value) -> Option<&'a str> {
    // A queued stop can resolve an overflow without a decoder fault. For
    // real faults prefer the gateway's permission or format classification.
    let raw = raw?;
    (state["phase"] != "stopped").then(|| state["code"].as_str().unwrap_or(raw))
}

fn ui_request(mut action: Value) -> Result<(Value, bool), String> {
    if !matches!(
        action["op"].as_str(),
        Some(
            "set"
                | "update"
                | "edit"
                | "select"
                | "play"
                | "pause"
                | "toggle"
                | "seek"
                | "volume"
                | "next"
                | "previous"
                | "stop"
                | "sleepTimer"
                | "snapshot"
                | "recover"
        )
    ) {
        return Err("不支持的播放操作。".into());
    }
    // This transport hint must never reach queue edit validation.
    let reply_only =
        action.as_object_mut().and_then(|a| a.remove("replyOnly")) == Some(Value::Bool(true));
    Ok((action, reply_only))
}

#[test]
fn single_reply_is_opt_in_and_never_accepts_decoder_or_internal_commands() {
    use serde_json::json;

    let legacy = json!({"op":"next","revision":1});
    assert_eq!(ui_request(legacy.clone()).unwrap(), (legacy, false));
    let mut edit = json!({"op":"edit","revision":2,"baseRevision":1,"repeatMode":"off"});
    let original = edit.clone();
    edit["replyOnly"] = json!(true);
    assert_eq!(ui_request(edit).unwrap(), (original, true));
    for op in ["event", "remote", "revalidate"] {
        assert!(ui_request(json!({"op":op,"replyOnly":true})).is_err());
    }
}

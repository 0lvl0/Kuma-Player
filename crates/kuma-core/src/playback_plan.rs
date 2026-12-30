//! Identical skip, loop and automatic advance rules for the native session
//! and the immutable queue snapshots used by the WebView player.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Repeat {
    #[default]
    Off,
    All,
    One,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    generation: u64,
    queue_length: u32,
    queue_index: u32,
    repeat_mode: Repeat,
}

pub(crate) fn plan(payload: Value) -> Result<Value, String> {
    let Snapshot {
        generation,
        queue_length: len,
        queue_index: index,
        repeat_mode: repeat,
    } = serde_json::from_value(payload).map_err(|_| "播放队列参数无效。")?;
    if index >= len || generation > (1_u64 << 53) - 1 {
        return Err("播放队列位置或版本无效。".into());
    }
    let plan = decide(len, index, repeat);
    Ok(json!({
        "generation": generation,
        "previousIndex": plan.previous,
        "nextIndex": plan.next,
        "advanceIndex": plan.advance,
        "loopCurrent": plan.loop_current,
        "restartOnAdvance": plan.restart_on_advance,
    }))
}

#[derive(Default, Clone, Copy)]
pub(crate) struct Plan {
    pub previous: Option<u32>,
    pub next: Option<u32>,
    pub advance: Option<u32>,
    pub loop_current: bool,
    pub restart_on_advance: bool,
}

pub(crate) fn decide(len: u32, index: u32, repeat: Repeat) -> Plan {
    if index >= len {
        return Plan::default();
    }
    // Explicit skips can leave a single-track loop. Automatic playback must
    // stay on that decoder, so it has no other item to preload in this case.
    let wrap = repeat != Repeat::Off && len > 1;
    let previous = index.checked_sub(1).or(wrap.then_some(len - 1));
    let next = (index + 1 < len).then_some(index + 1).or(wrap.then_some(0));
    let loop_current = repeat == Repeat::One || (repeat == Repeat::All && len == 1);
    let advance = if loop_current { None } else { next };
    Plan {
        previous,
        next,
        advance,
        loop_current,
        restart_on_advance: repeat == Repeat::All && advance.is_some(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(index: u32, length: u32, mode: &str) -> Value {
        json!({"generation":17, "queueIndex":index, "queueLength":length, "repeatMode":mode})
    }

    #[tokio::test]
    async fn dispatch_keeps_revisions_distinct_after_reordering_or_skipping() {
        let directory = tempfile::tempdir().unwrap();
        let core = crate::Core::open(directory.path().into()).unwrap();
        let mut later = request(2, 3, "off");
        later["generation"] = json!(18);
        let (old, current) = tokio::join!(
            core.dispatch("playback:plan", request(0, 3, "off")),
            core.dispatch("playback:plan", later),
        );
        let (old, current) = (old.unwrap(), current.unwrap());
        assert_eq!(old["generation"], 17);
        assert_eq!(old["advanceIndex"], 1);
        assert_eq!(current["generation"], 18);
        assert!(current["advanceIndex"].is_null());
    }

    #[test]
    fn automatic_and_manual_transitions_follow_repeat_mode() {
        for (i, len, mode, prev, next, advance, looping, restart) in [
            (0, 1, "off", None, None, None, false, false),
            (0, 1, "one", None, None, None, true, false),
            (0, 1, "all", None, None, None, true, false),
            (0, 3, "off", None, Some(1), Some(1), false, false),
            (1, 3, "off", Some(0), Some(2), Some(2), false, false),
            (2, 3, "off", Some(1), None, None, false, false),
            (0, 3, "one", Some(2), Some(1), None, true, false),
            (2, 3, "one", Some(1), Some(0), None, true, false),
            (0, 3, "all", Some(2), Some(1), Some(1), false, true),
            (2, 3, "all", Some(1), Some(0), Some(0), false, true),
        ] {
            assert_eq!(
                plan(request(i, len, mode)).unwrap(),
                json!({
                    "generation":17, "previousIndex":prev, "nextIndex":next,
                    "advanceIndex":advance, "loopCurrent":looping, "restartOnAdvance":restart,
                }),
                "index {i} of {len}, repeat {mode}"
            );
        }
    }

    #[test]
    fn no_queue_copy_or_counter_wrap_for_maximum_js_array_length() {
        let mut payload = request(u32::MAX - 1, u32::MAX, "all");
        payload["generation"] = json!(9_007_199_254_740_991_u64);
        let result = plan(payload).unwrap();
        assert_eq!(result["generation"], 9_007_199_254_740_991_u64);
        assert_eq!(result["advanceIndex"], 0);
        assert_eq!(result["previousIndex"], u32::MAX - 2);
    }

    #[test]
    fn rejects_missing_tracks_or_imprecise_revisions() {
        for payload in [
            Value::Null,
            request(0, 0, "off"),
            request(2, 2, "all"),
            request(0, 1, "other"),
        ] {
            assert!(plan(payload).is_err());
        }
        for (key, invalid) in [
            ("generation", json!(1_u64 << 53)),
            ("queueIndex", json!(-1)),
            ("queueLength", json!(1.5)),
            ("repeatMode", Value::Null),
        ] {
            let mut payload = request(0, 2, "one");
            payload[key] = invalid;
            assert!(plan(payload).is_err());
        }
    }
}

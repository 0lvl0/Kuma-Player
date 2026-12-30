//! Preserve the core's per-work events while amortising WebView IPC and layout
//! during large scans. No timer can fire after a scan is stopped or superseded.
use serde_json::Value;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(crate) struct ScanEvents {
    pending: Vec<Value>,
    last: Option<Instant>,
}

impl ScanEvents {
    pub(crate) fn send(&mut self, channel: &str, data: Value, emit: impl Fn(&str, Value)) {
        self.at(Instant::now(), channel, data, emit);
    }

    fn at(&mut self, now: Instant, channel: &str, data: Value, emit: impl Fn(&str, Value)) {
        if channel == "library:workFound" {
            self.pending.push(data);
            if self.pending.len() >= 256
                || self
                    .last
                    .is_none_or(|last| now.duration_since(last) >= Duration::from_millis(120))
            {
                self.flush(&emit);
                self.last = Some(now);
            }
            return;
        }
        // A metadata event must not overtake the card whose title it updates.
        if channel.starts_with("library:") {
            self.flush(&emit);
            if matches!(data["phase"].as_str(), Some("started" | "completed")) {
                self.last = None;
            }
        }
        emit(channel, data);
    }

    pub(crate) fn flush(&mut self, emit: impl Fn(&str, Value)) {
        if self.pending.is_empty() {
            return;
        }
        let mut cards = std::mem::take(&mut self.pending);
        let payload = if cards.len() == 1 {
            cards.pop().unwrap()
        } else {
            Value::Array(cards)
        };
        emit("library:workFound", payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    #[test]
    fn first_card_is_immediate_then_updates_are_ordered_and_bounded() {
        let mut events = ScanEvents::default();
        let log = RefCell::new(Vec::new());
        let emit = |event: &str, data| log.borrow_mut().push((event.to_owned(), data));
        let start = Instant::now();
        for id in 0..1000 {
            events.at(start, "library:workFound", json!({"id": id}), emit);
        }
        assert_eq!(log.borrow()[0].1["id"], 0);
        events.at(start, "library:metadataUpdated", json!({"id":999}), emit);
        events.at(start, "library:workFound", json!({"id":1000}), emit);
        events.at(
            start + Duration::from_millis(130),
            "library:workFound",
            json!({"id":1001}),
            emit,
        );
        events.at(
            start + Duration::from_millis(131),
            "library:scanProgress",
            json!({"phase":"completed"}),
            emit,
        );
        let list = log.into_inner();
        assert_eq!(list.len(), 8);
        assert_eq!(list[5].0, "library:metadataUpdated");
        let mut ids = Vec::new();
        for (_, cards) in list.iter().filter(|(s, _)| s == "library:workFound") {
            let batch = cards
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(cards));
            assert!(batch.len() <= 256);
            ids.extend(batch.iter().map(|c| c["id"].as_u64().unwrap()));
        }
        assert_eq!(ids, (0..=1001u64).collect::<Vec<_>>());
        assert!(events.pending.is_empty());
    }
}

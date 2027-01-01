// The actor owns the deadline, even with no queue or a suspended WebView.
// Timer updates, expiry and track changes are ordered by the same consumer.
use super::{inbox::Inbox, Engine, Message, Reply};
use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub(super) struct SleepTimer {
    deadline: Option<u64>,
    minutes: u64,
    next_track_id: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl SleepTimer {
    fn update(&mut self, engine: &mut Engine, action: &Value) -> Reply {
        match (action.get("track"), action.get("minutes")) {
            (None, None) => {} // Read after a WebView reload.
            (Some(Value::Bool(true)), None) => {
                self.next_track_id += 1;
                engine.set_track_timer(Some(self.next_track_id))?;
                self.deadline = None;
            }
            (None, Some(Value::Null)) => {
                engine.set_track_timer(None)?;
                self.deadline = None;
            }
            (None, Some(value)) => {
                let minutes = value
                    .as_u64()
                    .filter(|m| (1..=1440).contains(m))
                    .ok_or("定时时长须为 1–1440 分钟的整数。")?;
                engine.set_track_timer(None)?;
                self.minutes = minutes;
                self.deadline = Some(now_ms() + minutes * 60_000);
            }
            _ => return Err("无效的定时方式。".into()),
        }
        if let Some(id) = engine.track_timer() {
            return Ok(json!({"track":true,"id":id}));
        }
        Ok(self.deadline.map_or(
            Value::Null,
            |deadline| json!({"deadline":deadline,"minutes":self.minutes}),
        ))
    }

    // Like timeout(), but check wall time before dequeuing too. A device
    // sleep or a busy stream of decoder callbacks must not defer the stop.
    pub(super) async fn recv(
        &mut self,
        inbox: &Inbox,
        engine: &mut Engine,
    ) -> Result<Message, u64> {
        loop {
            let message = if let Some(deadline) = self.deadline {
                let remaining = deadline.saturating_sub(now_ms());
                if remaining == 0 {
                    self.deadline = None;
                    return Err(deadline);
                }
                let Some(message) = inbox.pop(engine) else {
                    // A timeout can return a ready message even after the deadline.
                    // Wait only for notification, then recheck the wall clock before
                    // letting a late track change or timer replacement through.
                    let _ =
                        tokio::time::timeout(Duration::from_millis(remaining), inbox.notified())
                            .await;
                    continue;
                };
                message
            } else {
                inbox.recv(engine).await
            };
            match message {
                Message::Request {
                    action, response, ..
                } if action["op"] == "sleepTimer" => {
                    let _ = response.send(self.update(engine, &action));
                }
                other => return Ok(other),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[test]
    fn timer_read_replace_and_cancel_preserve_only_the_current_deadline() {
        let mut timer = SleepTimer::default();
        let mut engine = Engine::default();
        let mut update = |action: Value| timer.update(&mut engine, &action);
        let before = now_ms();
        let first = update(json!({"minutes":1})).unwrap();
        assert!(first["deadline"].as_u64().unwrap() >= before + 60_000);
        for invalid in [json!(0), json!(-1), json!(1.2), json!("1"), json!(1441)] {
            assert!(update(json!({"minutes":invalid})).is_err());
        }
        assert!(update(json!({"track":true})).is_err()); // No current track.
        assert!(update(json!({"track":true,"minutes":15})).is_err());
        assert_eq!(update(json!({})).unwrap(), first);
        let next = update(json!({"minutes":1440})).unwrap();
        assert_eq!(next["minutes"], 1440);
        assert_ne!(next["deadline"], first["deadline"]);
        assert!(update(json!({"minutes":null})).unwrap().is_null());
        assert!(update(json!({})).unwrap().is_null());
    }

    #[tokio::test]
    async fn expiry_precedes_messages_ready_on_wake_without_losing_a_request() {
        use std::{
            future::Future,
            task::{Context, Waker},
        };

        let inbox = Inbox::new();
        let mut engine = Engine::default();
        let deadline = now_ms() + 100;
        let mut timer = SleepTimer {
            deadline: Some(deadline),
            ..Default::default()
        };
        let (tx, mut reply) = oneshot::channel();
        {
            // Suspend the actor while it is waiting for the next command.
            // On wake both the deadline and a new timer are ready.
            let mut waiting = std::pin::pin!(timer.recv(&inbox, &mut engine));
            assert!(waiting
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending());
            tokio::time::sleep(Duration::from_millis(110)).await;
            inbox
                .request(json!({"op":"sleepTimer","minutes":2}), true, tx)
                .await
                .unwrap();
            inbox
                .request(json!({"op":"snapshot"}), true, oneshot::channel().0)
                .await
                .unwrap();
            assert!(matches!(waiting.await, Err(d) if d == deadline));
        }
        assert_eq!(reply.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        assert!(matches!(timer.recv(&inbox, &mut engine).await,
            Ok(Message::Request { action, .. }) if action["op"] == "snapshot"));
        assert_eq!(reply.await.unwrap().unwrap()["minutes"], 2);
    }

    #[tokio::test]
    async fn expires_once_without_webview_or_decoder_events_and_keeps_the_inbox_live() {
        let inbox = Inbox::new();
        let mut engine = Engine::default();
        let mut timer = SleepTimer::default();
        let (tx, reply) = oneshot::channel();
        inbox
            .request(json!({"op":"sleepTimer","minutes":1}), true, tx)
            .await
            .unwrap();
        let (tx, _) = oneshot::channel();
        inbox.request(json!({"op":"set"}), true, tx).await.unwrap();
        assert!(matches!(timer.recv(&inbox, &mut engine).await,
            Ok(Message::Request { action, .. }) if action["op"] == "set"));
        assert_eq!(
            reply.await.unwrap().unwrap()["deadline"],
            timer.deadline.unwrap()
        );
        let deadline = now_ms() + 20;
        timer.deadline = Some(deadline);
        assert!(matches!(timer.recv(&inbox, &mut engine).await, Err(d) if d == deadline));
        assert!(now_ms() >= deadline);
        let (tx, _) = oneshot::channel();
        inbox.request(json!({"op":"set"}), true, tx).await.unwrap();
        assert!(matches!(
            timer.recv(&inbox, &mut engine).await,
            Ok(Message::Request { .. })
        ));
    }
}

//! One FIFO for UI commands and native callbacks. Only UI producers may wait.
//! A decoder callback must return to the main looper without spawning a task.
use super::{DecoderEvent, Engine, Message, Reply, Value, UNAVAILABLE};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio::sync::{oneshot, Notify, Semaphore};

const REQUESTS: usize = 64;
const CLOCK_LIMIT: usize = REQUESTS - 12;
const LIMIT: usize = 256; // Commands and callbacks; two extra slots for route loss.

pub(super) struct Inbox {
    queue: Mutex<VecDeque<Message>>,
    available: Notify,
    requests: Arc<Semaphore>,
}

impl Inbox {
    pub(super) fn new() -> Self {
        Self {
            queue: Mutex::default(),
            available: Notify::new(),
            requests: Arc::new(Semaphore::new(REQUESTS)),
        }
    }

    pub(super) async fn request(
        &self,
        action: Value,
        reply_only: bool,
        response: oneshot::Sender<Reply>,
    ) -> Result<(), String> {
        let slot = self
            .requests
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let mut queue = self.queue.lock().map_err(|_| UNAVAILABLE)?;
        if self.requests.is_closed() {
            return Err(UNAVAILABLE.into());
        }
        queue.push_back(Message::Request {
            action,
            reply_only,
            response,
            _slot: slot,
        });
        drop(queue);
        self.available.notify_one();
        Ok(())
    }

    #[cfg(any(target_os = "ios", test))]
    pub(super) fn headphones_removed(&self) {
        let Ok(mut queue) = self.queue.lock() else {
            return;
        };
        if self.requests.is_closed() || matches!(queue.back(), Some(Message::HeadphonesRemoved)) {
            return;
        }
        // Never wait on a UI permit or merge into a stale decoder load.
        // During route flapping keep the first pause and the most recent
        // one, in case a play request was enqueued between them.
        if let Some((i, _)) = queue
            .iter()
            .enumerate()
            .filter(|(_, m)| matches!(m, Message::HeadphonesRemoved))
            .nth(1)
        {
            queue.remove(i);
        }
        queue.push_back(Message::HeadphonesRemoved);
        drop(queue);
        self.available.notify_one();
    }

    pub(super) fn decoder(&self, event: DecoderEvent) {
        let Ok(mut queue) = self.queue.lock() else {
            return;
        };
        if self.requests.is_closed() || (event.is_time() && queue.len() >= CLOCK_LIMIT) {
            return;
        }
        // Reserve space for admitted UI requests even during a burst of
        // callbacks. Prefer evicting a clock, never a command with a reply.
        if queue.len() >= LIMIT - REQUESTS {
            if queue
                .iter()
                .any(|m| matches!(m, Message::Decoder(e) if e.load_id() > event.load_id()))
            {
                return;
            }
            if let Some(i) = queue
                .iter()
                .position(|m| matches!(m,Message::Decoder(e) if e.is_time()))
            {
                queue.remove(i);
            } else if let Some(i) = queue
                .iter()
                .position(|m| matches!(m, Message::Decoder(e) if e.load_id() < event.load_id()))
            {
                // A decoder for a newer load already exists. Its first
                // acknowledgement must survive a backlog from the last one.
                queue.remove(i);
            } else {
                Self::compact(&mut queue, event);
                return;
            }
        }
        queue.push_back(Message::Decoder(event));
        drop(queue);
        self.available.notify_one();
    }

    fn compact(queue: &mut VecDeque<Message>, event: DecoderEvent) {
        // All callbacks now belong to this load. At most 64 requests and
        // two route events separate >=126 callbacks into at most 67 runs.
        // Treat the incoming event as a virtual last element.
        let mut fallback = None;
        let pair = (0..queue.len()).rev().find(|&i| {
            let Message::Decoder(left) = &queue[i] else {
                return false;
            };
            let right = match queue.get(i + 1) {
                Some(Message::Decoder(right)) => right,
                Some(_) => return false,
                None => &event,
            };
            fallback.get_or_insert(i);
            !left.is_seeked() && !right.is_seeked()
        });
        let i = pair.or(fallback).expect("adjacent decoder callbacks");
        let later = if i + 1 == queue.len() {
            event
        } else {
            let Some(Message::Decoder(later)) = queue.remove(i + 1) else {
                unreachable!()
            };
            queue.push_back(Message::Decoder(event));
            later
        };
        let Message::Decoder(left) = &mut queue[i] else {
            unreachable!()
        };
        left.merge_lost(later);
    }

    pub(super) fn pop(&self, engine: &Engine) -> Option<Message> {
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut head = queue.pop_front()?;
        if let Message::Decoder(e) = &mut head {
            engine.prioritize_stop(
                e,
                queue.iter().map_while(|m| match m {
                    Message::Decoder(next) => Some(next),
                    _ => None,
                }),
            );
        }
        Some(head)
    }

    pub(super) async fn notified(&self) {
        self.available.notified().await;
    }

    pub(super) async fn recv(&self, engine: &Engine) -> Message {
        loop {
            if let Some(message) = self.pop(engine) {
                return message;
            }
            self.notified().await;
        }
    }
}

pub(super) struct Consumer<'a>(pub(super) &'a Inbox);
impl Drop for Consumer<'_> {
    fn drop(&mut self) {
        self.0.requests.close();
        self.0
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }
}

#[cfg(test)]
mod overload;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn event(n: usize) -> DecoderEvent {
        serde_json::from_value(json!({"event":"error","id":1,"serial":1,"code":n.to_string()}))
            .unwrap()
    }

    #[tokio::test]
    async fn dropping_mobile_consumer_releases_replies_and_rejects_late_work() {
        let inbox = Inbox::new();
        let consumer = Consumer(&inbox);
        let (send, mut reply) = oneshot::channel();
        inbox
            .request(json!({"op":"play"}), true, send)
            .await
            .unwrap();
        drop(consumer);
        assert_eq!(reply.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        let (send, _) = oneshot::channel();
        assert!(inbox
            .request(json!({"op":"play"}), true, send)
            .await
            .is_err());
        inbox.decoder(event(1));
        assert!(inbox.queue.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn callbacks_stay_ordered_around_user_requests_after_the_old_capacity() {
        let inbox = Inbox::new();
        let engine = Engine::default();
        for i in 0..80 {
            inbox.decoder(event(i));
        }
        let (send, _recv) = oneshot::channel();
        inbox
            .request(json!({"op":"pause"}), true, send)
            .await
            .unwrap();
        for i in 80..150 {
            inbox.decoder(event(i));
        }
        for i in 0..150 {
            if i == 80 {
                assert!(matches!(
                    inbox.recv(&engine).await,
                    Message::Request {
                        reply_only: true,
                        ..
                    }
                ));
            }
            let Message::Decoder(row) = inbox.recv(&engine).await else {
                panic!("unexpected command")
            };
            assert_eq!(row.error_code(), Some(i.to_string().as_str()));
        }
    }

    #[tokio::test]
    async fn stale_overload_cannot_displace_a_new_load() {
        let inbox = Inbox::new();
        let next = || serde_json::from_value(json!({"event":"ready","id":2,"serial":2})).unwrap();
        for i in 0..LIMIT {
            inbox.decoder(event(i));
        }
        inbox.decoder(next());
        assert!(
            matches!(inbox.queue.lock().unwrap().back(), Some(Message::Decoder(e)) if e.load_id()==2 && e.error_code().is_none())
        );
        for _ in 0..LIMIT - REQUESTS - 1 {
            inbox.decoder(next());
        }
        inbox.decoder(event(0));
        assert!(inbox.queue.lock().unwrap().iter().all(
            |item| matches!(item, Message::Decoder(e) if e.load_id()==2 && e.error_code().is_none())
        ));
    }

    #[tokio::test]
    async fn route_loss_survives_full_request_slots_and_callback_overload() {
        let inbox = Inbox::new();
        let engine = Engine::default();
        for i in 0..LIMIT - REQUESTS {
            inbox.decoder(event(i));
        }
        for n in 0..REQUESTS {
            let (send, _) = oneshot::channel();
            inbox.request(json!(n), true, send).await.unwrap();
        }
        for n in 0..100 {
            inbox.headphones_removed();
            inbox.decoder(event(n));
        }
        inbox.headphones_removed();
        assert!(inbox.queue.lock().unwrap().len() <= LIMIT + 2);
        let mut requests = 0;
        let mut pauses = 0;
        while let Some(message) = inbox.pop(&engine) {
            match message {
                Message::Request { action, .. } => {
                    assert_eq!(action, requests);
                    requests += 1;
                }
                Message::HeadphonesRemoved => {
                    assert_eq!(requests, REQUESTS);
                    pauses += 1;
                }
                Message::Decoder(_) => {}
            }
        }
        assert_eq!(pauses, 2);
    }

    #[tokio::test]
    async fn overload_drops_clocks_first_then_reports_a_bounded_decoder_failure() {
        let inbox = Inbox::new();
        for _ in 0..400 {
            inbox.decoder(
                serde_json::from_value(json!({"event":"time","id":1,"serial":1})).unwrap(),
            );
        }
        assert_eq!(inbox.queue.lock().unwrap().len(), CLOCK_LIMIT);
        for i in 0..400 {
            inbox.decoder(event(i));
        }
        let queue = inbox.queue.lock().unwrap();
        assert_eq!(queue.len(), LIMIT - REQUESTS);
        assert!(matches!(queue.back(),Some(Message::Decoder(e)) if e.error_code()==Some("other")));
    }
}

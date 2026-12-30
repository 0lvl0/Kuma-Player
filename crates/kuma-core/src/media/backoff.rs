//! A short, demand-driven pause for WebKit reopening the same failed Range.
//! Entries contain only the account-scoped cache key, range and response
//! status. No timers, requests or tasks are created until a reader returns.
use super::{download::Key, transient, StatusCode};
use std::{collections::VecDeque, sync::Mutex, time::Duration};
use tokio::time::Instant;

const CAPACITY: usize = 32;
const FIRST: Duration = Duration::from_millis(900);
const REPEATED: Duration = Duration::from_millis(1500);
const HISTORY: Duration = Duration::from_secs(6);

// An abbreviated seek and an aligned read can cover different bytes even
// within the same cache block. They shouldn't delay each other.
type Span = Option<(u64, u64)>;

struct Failure {
    key: Key,
    span: Span,
    status: StatusCode,
    until: Instant,
}

#[derive(Default)]
pub(super) struct Backoff(Mutex<VecDeque<Failure>>);

impl Backoff {
    pub fn pending(&self, key: &Key, span: Span) -> Option<(Instant, StatusCode)> {
        let failures = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let entry = failures.iter().find(|f| &f.key == key && f.span == span)?;
        (entry.until > Instant::now()).then_some((entry.until, entry.status))
    }

    pub fn observe(&self, key: &Key, span: Span, status: StatusCode) {
        let mut failures = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        let mut repeated = false;
        failures.retain(|f| {
            if f.until + HISTORY <= now {
                return false;
            }
            if &f.key == key && f.span == span {
                repeated = true;
                return false;
            }
            true
        });
        if !transient(status) {
            return;
        }
        if failures.len() == CAPACITY {
            failures.pop_front();
        }
        failures.push_back(Failure {
            key: key.clone(),
            span,
            status,
            until: now + if repeated { REPEATED } else { FIRST },
        });
    }
}

#[cfg(test)]
mod tests;

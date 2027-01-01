// A summary represents adjacent callbacks from one load. Each class has
// its own acceptance floor; seek and remote stop can outlive a play/pause.
use super::*;

#[derive(Clone, Copy)]
struct Ack {
    serial: u64,
    position: Option<f64>,
    duration: Option<f64>,
}

#[derive(Clone, Copy)]
struct Stop {
    serial: u64,
    // A later seek acknowledgement must not change the saved resume point.
    prior: Option<Ack>,
}

#[derive(Default, Clone, Copy)]
pub(super) struct Overflow {
    stop: Option<Stop>,
    remote: Option<u64>,
    seeked: Option<Ack>,
    terminal: Option<u64>,
    transport: Option<u64>,
}

impl Overflow {
    fn from_event(e: &DecoderEvent) -> Self {
        if let Some(loss) = &e.overflow {
            return **loss;
        }
        let mut loss = Self::default();
        match e.event {
            Remote if e.action.as_deref() == Some("stop") => {
                loss.stop = Some(Stop {
                    serial: e.serial,
                    prior: None,
                })
            }
            Remote => loss.remote = Some(e.serial),
            Seeked => {
                loss.seeked = Some(Ack {
                    serial: e.serial,
                    position: e.position_ms,
                    duration: e.duration_ms,
                })
            }
            Error if e.is_terminal_error() => loss.terminal = Some(e.serial),
            Time => {}
            _ => loss.transport = Some(e.serial),
        }
        loss
    }

    fn append(&mut self, later: Self) {
        let latest = |a: Option<Ack>, b: Option<Ack>| {
            if a.map(|x| x.serial) >= b.map(|x| x.serial) {
                a
            } else {
                b
            }
        };
        if let Some(mut stop) = later
            .stop
            .filter(|s| self.stop.is_none_or(|old| s.serial > old.serial))
        {
            stop.prior = latest(self.seeked, stop.prior);
            self.stop = Some(stop);
        }
        self.seeked = latest(self.seeked, later.seeked);
        self.remote = self.remote.max(later.remote);
        self.terminal = self.terminal.max(later.terminal);
        self.transport = self.transport.max(later.transport);
    }

    fn valid_stop(&self, engine: &Engine) -> Option<Stop> {
        self.stop
            .filter(|s| (engine.remote_serial..=engine.serial).contains(&s.serial))
    }

    fn lost_decoder(&self, engine: &Engine) -> bool {
        self.terminal
            .is_some_and(|s| (engine.load_serial..=engine.serial).contains(&s))
    }

    // Conservative for transport events: we cannot reconstruct the order
    // of individual Playing/Ended transitions once they have been folded.
    fn affects(&self, engine: &Engine) -> bool {
        self.remote
            .is_some_and(|s| (engine.remote_serial..=engine.serial).contains(&s))
            || self.seeked.is_some_and(|ack| engine.accepts_ack(ack))
            || (engine.phase != Phase::Ended
                && (self.lost_decoder(engine)
                    || self
                        .transport
                        .is_some_and(|s| (engine.transport_serial..=engine.serial).contains(&s))))
    }
}

impl DecoderEvent {
    /// Collapse consecutive callbacks in FIFO order. Never promote a wire
    /// error into a synthetic fault based on its code or other input fields.
    pub fn merge_lost(&mut self, later: Self) {
        assert_eq!(self.id, later.id);
        if self.overflow.is_none() {
            self.overflow = Some(Box::new(Overflow::from_event(self)));
            self.event = Error;
            self.code = None;
            self.action = None;
        }
        self.overflow
            .as_mut()
            .unwrap()
            .append(Overflow::from_event(&later));
    }
}

impl Engine {
    fn accepts_ack(&self, ack: Ack) -> bool {
        self.phase != Phase::Ended
            && (self.clock.seeking.is_some() || self.clock.restoring)
            && (self.clock.seeking.unwrap_or(self.transport_serial)..=self.serial)
                .contains(&ack.serial)
    }

    /// Called synchronously at dequeue. Only a fault that would stop this
    /// decoder can give way to a pending stop. Leave later entries in place:
    /// they are ignored after stop, or consumed normally if this loss is stale.
    pub fn prioritize_stop<'a>(
        &self,
        head: &mut DecoderEvent,
        following: impl Iterator<Item = &'a DecoderEvent>,
    ) {
        let Some(loss) = head.overflow.as_deref_mut() else {
            return;
        };
        if !self.active
            || head.id != self.id
            || loss.valid_stop(self).is_some()
            || !loss.affects(self)
        {
            return;
        }
        let mut pending = *loss;
        for e in following.take_while(|e| e.id == self.id) {
            pending.append(Overflow::from_event(e));
            if let Some(stop) = pending.valid_stop(self) {
                loss.stop = Some(stop);
                break;
            }
        }
    }

    pub(super) async fn overflow(
        &mut self,
        core: &Arc<Core>,
        out: &mut Transition,
        loss: &Overflow,
    ) -> Result<bool, String> {
        if let Some(stop) = loss.valid_stop(self) {
            if let Some(ack) = stop.prior.filter(|ack| self.accepts_ack(*ack)) {
                self.clock.observe(Seeked, ack.position, ack.duration, None);
            }
            self.remote_serial = stop.serial;
            self.control(core, out, "stop", &Value::Null).await?;
        } else if loss.affects(self) {
            // No route-based fallback or network retry for a host queue fault.
            let code = if !self.save(core).await || !self.queue.authorized(core).await {
                "permission"
            } else {
                "other"
            };
            self.fail(core, out, code);
        } else {
            self.refresh_on_resume |= loss.lost_decoder(self);
            return Ok(false);
        }
        Ok(true)
    }
}

use super::*;
use Kind::*;

mod overflow;

/// NativeAudioEvent on Apple platforms and the Media3 callback on Android.
/// Unrelated keys are discarded while parsing. Routine clock samples carry
/// numbers and an enum only, with no owned JSON maps or strings.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecoderEvent {
    event: Kind,
    id: u64,
    serial: u64,
    position_ms: Option<f64>,
    duration_ms: Option<f64>,
    buffered_ms: Option<f64>,
    code: Option<String>,
    action: Option<String>,
    // Only the host FIFO can mark a delivery failure. Normal callbacks
    // (especially clock samples) never allocate a summary.
    #[serde(skip)]
    overflow: Option<Box<overflow::Overflow>>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Remote,
    Ready,
    Playing,
    Waiting,
    Paused,
    Time,
    Seeked,
    Ended,
    Error,
}

impl DecoderEvent {
    pub fn load_id(&self) -> u64 {
        self.id
    }

    pub(super) fn is_control(&self, autoplay: bool) -> bool {
        // A Paused callback for a UI command is only an acknowledgement.
        // A pause while the engine still intends to play is a new interruption.
        self.event == Remote || (self.event == Paused && autoplay)
    }

    pub fn is_time(&self) -> bool {
        self.event == Time
    }

    pub fn is_seeked(&self) -> bool {
        self.event == Seeked
    }

    // Both platforms release their decoder when reporting a classified error.
    // A play, pause or seek in transit cannot make that decoder usable again.
    fn is_terminal_error(&self) -> bool {
        self.event == Error
            && matches!(
                self.code.as_deref(),
                Some("network" | "permission" | "decode" | "unsupported" | "other")
            )
    }

    pub fn error_code(&self) -> Option<&str> {
        (self.event == Error).then_some(self.code.as_deref().unwrap_or("other"))
    }
}

impl Clock {
    fn observe(
        &mut self,
        event: Kind,
        position: Option<f64>,
        duration: Option<f64>,
        buffered: Option<f64>,
    ) {
        if let Some(duration) = checked_millis(duration).filter(|n| *n != 0) {
            self.duration = Some(duration);
            // A fresh decoder can correct an older, longer saved timeline.
            self.position = self.position.min(duration);
        }
        if self.seeking.is_some() && event != Seeked {
            return;
        }
        // A missing range means the current position is no longer known to be buffered.
        self.buffered = checked_millis(buffered);
        // The only supported backward jumps are explicit seeks or fresh
        // loads. Both install their target before the first callback. Late
        // ready, pause and failure notifications must not rewind the clock.
        if let Some(position) = checked_millis(position) {
            if position >= self.position || (self.seeking.is_some() && position > 0) {
                self.position = position.min(self.duration.unwrap_or(MAX_SAFE));
                if matches!(event, Playing | Time | Seeked) {
                    self.restoring = false;
                }
            }
        }
        if event == Seeked {
            self.seeking = None;
            self.stable_from = self.position;
        }
    }

    fn safe_to_warm(&self) -> bool {
        let (Some(duration), Some(buffered)) = (self.duration, self.buffered) else {
            return false;
        };
        // Match the WebView policy. Never spend the last useful bandwidth on
        // the next track while the active decoder still needs that range.
        let left = duration.saturating_sub(self.position);
        self.seeking.is_none()
            && !self.restoring
            && self.position.saturating_sub(self.stable_from) >= 750
            && (250..=12_000.min(duration * 35 / 100)).contains(&left)
            && buffered >= duration.saturating_sub(150).min(self.position + 6000)
    }
}

impl Engine {
    pub(super) async fn event(
        &mut self,
        core: &Arc<Core>,
        out: &mut Transition,
        payload: &DecoderEvent,
        may_prefetch: bool,
    ) -> Result<bool, String> {
        if !self.active || payload.id != self.id {
            return Ok(false);
        }
        if let Some(loss) = &payload.overflow {
            return self.overflow(core, out, loss).await;
        }
        // Play/pause may overtake the acknowledgment of an in-flight seek.
        // Only a subsequent seek or load invalidates that acknowledgment.
        let floor = match payload.event {
            Error if payload.is_terminal_error() => self.load_serial,
            Seeked => self.clock.seeking.unwrap_or(self.transport_serial),
            // The platform can send multiple key presses before receiving
            // our first command. Accept all of them for this same item.
            Remote => self.remote_serial,
            _ => self.transport_serial,
        };
        if !(floor..=self.serial).contains(&payload.serial) {
            return Ok(false);
        }
        let event = payload.event;
        if event == Remote {
            let Some(
                action @ ("play" | "pause" | "toggle" | "next" | "previous" | "stop" | "seek"),
            ) = payload.action.as_deref()
            else {
                return Err(INVALID.into());
            };
            self.remote_serial = payload.serial;
            if action == "seek" {
                self.seek(
                    core,
                    out,
                    checked_millis(payload.position_ms).ok_or(INVALID)?,
                );
            } else {
                self.control(core, out, action, &Value::Null).await?;
            }
            return Ok(true);
        }
        if self.phase == Phase::Ended {
            // Preserve the completed state if the idle decoder was lost.
            // A subsequent replay must load a new one, not seek the old one.
            self.refresh_on_resume |= payload.is_terminal_error();
            return Ok(false);
        }
        if (event == Seeked && self.clock.seeking.is_none() && !self.clock.restoring)
            || (matches!(event, Time | Ended) && (self.clock.seeking.is_some() || !self.autoplay))
            || (event == Playing && !self.autoplay && !self.interrupted)
        {
            return Ok(false);
        }
        // A terminal failure can outlive a command, its old clock cannot.
        if event != Error || payload.serial >= self.transport_serial {
            self.clock.observe(
                event,
                payload.position_ms,
                payload.duration_ms,
                payload.buffered_ms,
            );
        }
        match event {
            Ready if self.phase == Phase::Loading => self.phase = Phase::Waiting,
            Playing => {
                self.interrupted = false;
                self.autoplay = true;
                self.phase = Phase::Playing;
                self.queue.confirm_start(core).await;
            }
            Waiting if self.autoplay => {
                self.cancel_warm(core);
                self.phase = Phase::Waiting;
            }
            Paused => {
                self.cancel_warm(core);
                self.interrupted |= self.autoplay;
                self.autoplay = false;
                self.phase = Phase::Paused;
            }
            Ended => {
                self.ended(core, out).await;
                return Ok(true);
            }
            Error => {
                self.decoder_error(core, out, payload.code.as_deref()).await;
                return Ok(true);
            }
            _ => {}
        }
        let urgent = matches!(event, Paused | Seeked);
        if (urgent || (self.clock.seeking.is_none() && self.clock.position >= self.clock.save_at))
            && !self.checkpoint(core, !urgent).await
        {
            self.fail(core, out, "permission");
        } else if (!may_prefetch || self.track_timer.is_some()) && self.warm.is_some() {
            self.cancel_warm(core);
        } else if may_prefetch
            && self.track_timer.is_none()
            && self.warm.is_none()
            && self.phase == Phase::Playing
            && self.clock.safe_to_warm()
        {
            self.warm = self.queue.prefetch(core).map(Warm);
        }
        Ok(true)
    }

    async fn ended(&mut self, core: &Arc<Core>, out: &mut Transition) {
        self.cancel_warm(core);
        if let Some(duration) = self.clock.duration {
            self.clock.position = duration;
        } else if self.clock.position > 0 {
            self.clock.duration = Some(self.clock.position);
        }
        if !self.save(core).await {
            self.fail(core, out, "permission");
            return;
        }
        let plan = self.queue.plan();
        if self.track_timer.take().is_some() || (!plan.loop_current && plan.advance.is_none()) {
            // Finish like the last item in a queue. Replay remains available
            // and the user's repeat setting still applies on the next pass.
            self.autoplay = false;
            self.phase = Phase::Ended;
        } else if plan.loop_current {
            if self.refresh_on_resume {
                self.load(core, out, Start::Beginning, true).await;
            } else if self.queue.authorized(core).await {
                self.restart(core, out);
            } else {
                self.fail(core, out, "permission");
            }
        } else if let Some(index) = plan.advance {
            self.queue.index = index;
            let start = if plan.restart_on_advance {
                Start::Beginning
            } else {
                Start::Saved
            };
            self.load(core, out, start, true).await;
        }
    }

    async fn decoder_error(&mut self, core: &Arc<Core>, out: &mut Transition, code: Option<&str>) {
        self.cancel_warm(core);
        // AVPlayer sometimes reports only a generic transport error for a
        // rejected format. Only consult the just-validated decoder's routes.
        #[cfg(any(target_os = "ios", test))]
        let code = match self.routes.iter().find_map(|r| r.decoder_failure()) {
            Some("permission") => Some("permission"),
            Some(status) if matches!(code, Some("network" | "other")) => Some(status),
            _ => code,
        };
        if code == Some("permission")
            || !self.save(core).await
            || !self.queue.authorized(core).await
        {
            self.fail(core, out, "permission");
            return;
        }
        // A single retry retains the logical clock but gets a fresh decoder
        // id. Further recovery requires an explicit foreground/online signal.
        match code {
            Some("network") if self.autoplay && !self.retried => {
                self.retried = true;
                self.recover(core, out).await;
            }
            Some("network") => self.fail(core, out, "network"),
            Some("unsupported") => self.fail(core, out, "unsupported"),
            Some("decode") => self.fail(core, out, "decode"),
            _ => self.fail(core, out, "other"),
        }
    }
}

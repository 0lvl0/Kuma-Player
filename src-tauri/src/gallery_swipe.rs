//! WKWebView drops the scroll phases when it creates DOM wheel events.
//! Observe only the main window and leave its original scroll stream untouched.
use block2::RcBlock;
use objc2_app_kit::{
    NSEvent, NSEventMask, NSEventModifierFlags as Keys, NSEventPhase as Phase, NSEventType,
    NSWindow,
};
use std::{cell::Cell, ptr::NonNull};
use tauri::{Emitter, WebviewWindow};

pub struct Available;

#[derive(Default, Clone, Copy)]
enum Stroke {
    #[default]
    Idle,
    Pending {
        x: f64,
        y: f64,
    },
    Horizontal(f64),
    Pull(f64),
}

impl Stroke {
    // Send the full displacement so the view can drop intermediate frames.
    fn push(
        &mut self,
        phase: Phase,
        dx: f64,
        dy: f64,
        modified: bool,
    ) -> Option<(f64, &'static str)> {
        let began = phase.contains(Phase::Began);
        if began {
            *self = Self::Pending { x: 0., y: 0. };
        }
        let cancelled = modified || phase.contains(Phase::Cancelled);
        if cancelled || phase.contains(Phase::Ended) {
            return match std::mem::take(self) {
                Self::Horizontal(x) if cancelled => Some((x, "cancel")),
                Self::Horizontal(x) => Some((x + dx, "end")),
                Self::Pull(y) if !cancelled => Some((y - dy, "end")),
                Self::Pull(_) | Self::Pending { .. } if !began => Some((0., "cancel")),
                _ => None,
            };
        }
        if !phase.intersects(Phase::Began | Phase::Changed) {
            return None;
        }
        match *self {
            Self::Pending { x, y } => {
                let (x, y) = (x + dx, y + dy);
                // Allow a few diagonal points before committing to vertical scroll.
                if x.abs() >= 2. && x.abs() > y.abs() * 1.55 {
                    *self = Self::Horizontal(x);
                    Some((x, "start"))
                } else if y.abs() < 5. {
                    // Snapshot the list before WebKit can scroll it to the top.
                    // No visual movement until the initial axis is known.
                    *self = Self::Pending { x, y };
                    began.then_some((0., "pull"))
                } else if y.abs() > x.abs() * 1.3 {
                    // Signed displacement follows the picture: up is negative.
                    *self = Self::Pull(-y);
                    Some((-y, if began { "pull" } else { "move" }))
                } else {
                    *self = Self::Idle;
                    (!began).then_some((0., "cancel"))
                }
            }
            Self::Horizontal(x) if dx != 0. => {
                *self = Self::Horizontal(x + dx);
                Some((x + dx, "move"))
            }
            Self::Pull(y) if dy != 0. => {
                *self = Self::Pull(y - dy);
                Some((y - dy, "move"))
            }
            _ => None,
        }
    }
}

pub fn observe(window: WebviewWindow) -> Option<impl FnOnce()> {
    // Called on the main thread at Ready. The NSWindow is owned by Tauri.
    let native = window.ns_window().ok()?.cast::<NSWindow>();
    let number = unsafe { native.as_ref()? }.windowNumber();
    let stroke = Cell::new(Stroke::default());
    let origin = Cell::new((0.0, 0.0));
    let handler = RcBlock::new(move |ptr: NonNull<NSEvent>| {
        // AppKit lends the event for the duration of this callback.
        let event = unsafe { ptr.as_ref() };
        if event.windowNumber() != number {
            return ptr.as_ptr();
        }
        // Keep WKWebView page zoom disabled. The renderer hit-tests the
        // cursor and applies these per-event deltas to fullscreen photos only.
        if event.r#type() == NSEventType::Magnify {
            let delta = event.magnification();
            if delta != 0. {
                let point = event.locationInWindow();
                let _ = window.emit_to(
                    "main",
                    "gallery:swipe",
                    (point.x, point.y, delta, "magnify"),
                );
            }
        } else if event.momentumPhase().is_empty() {
            let phase = event.phase();
            let dx = -event.scrollingDeltaX();
            let dy = -event.scrollingDeltaY();
            let modified = event
                .modifierFlags()
                .intersects(Keys::Control | Keys::Option | Keys::Command | Keys::Shift);
            if phase.is_empty() {
                // A conventional mouse has no phases. Preserve pixel/line units.
                if !modified && dx.abs() > dy.abs() {
                    let point = event.locationInWindow();
                    let mode = u8::from(!event.hasPreciseScrollingDeltas());
                    let _ = window.emit_to("main", "gallery:swipe", (point.x, point.y, dx, mode));
                } else if !modified && dy.abs() > dx.abs() * 1.3 {
                    let point = event.locationInWindow();
                    let pixels = if event.hasPreciseScrollingDeltas() {
                        dy
                    } else {
                        dy * 16.
                    };
                    let _ = window.emit_to(
                        "main",
                        "gallery:swipe",
                        (point.x, point.y, pixels, "wheel-y"),
                    );
                }
            } else {
                // Routing must use the pointer at contact, even if deciding
                // the initial axis takes more than one event.
                if phase.contains(Phase::Began) {
                    let point = event.locationInWindow();
                    origin.set((point.x, point.y));
                }
                let mut state = stroke.get();
                let update = state.push(phase, dx, dy, modified);
                stroke.set(state);
                if let Some((distance, phase)) = update {
                    let (x, y) = origin.get();
                    let _ = window.emit_to("main", "gallery:swipe", (x, y, distance, phase));
                }
            }
        }
        ptr.as_ptr()
    });
    // The block always returns its original event. Remove the same token once
    // on the main thread, before Tauri tears down the window.
    let token = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::ScrollWheel | NSEventMask::Magnify,
            &handler,
        )?
    };
    Some(move || unsafe { NSEvent::removeMonitor(&token) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambiguous_first_points_do_not_discard_a_horizontal_swipe() {
        let mut stroke = Stroke::default();
        assert_eq!(stroke.push(Phase::Began, 1., 2., false), Some((0., "pull")));
        assert_eq!(stroke.push(Phase::Changed, 2., 1., false), None);
        assert_eq!(
            stroke.push(Phase::Changed, 7., 0., false),
            Some((10., "start"))
        );
    }

    #[test]
    fn horizontal_stroke_tracks_the_full_distance_even_after_reversing() {
        let mut stroke = Stroke::default();
        assert_eq!(stroke.push(Phase::Began, 1., 0., false), Some((0., "pull")));
        assert_eq!(
            stroke.push(Phase::Changed, 1., 1., false),
            Some((2., "start"))
        );
        assert_eq!(
            stroke.push(Phase::Changed, 70., 0., false),
            Some((72., "move"))
        );
        assert_eq!(
            stroke.push(Phase::Changed, -81., 40., false),
            Some((-9., "move"))
        );
        assert_eq!(
            stroke.push(Phase::Ended, -1., 0., false),
            Some((-10., "end"))
        );
        assert_eq!(stroke.push(Phase::Changed, 80., 0., false), None);
    }

    #[test]
    fn diagonal_or_modified_strokes_stay_silent_until_the_next_begin() {
        let mut stroke = Stroke::default();
        for (x, y, modified) in [(12., 10., false), (90., 1., true), (1., 90., true)] {
            assert_eq!(stroke.push(Phase::Began, x, y, modified), None);
            assert_eq!(stroke.push(Phase::Changed, 100., 0., false), None);
            assert_eq!(stroke.push(Phase::Ended, 0., 0., false), None);
        }
    }

    #[test]
    fn upward_pulls_include_pending_points_and_keep_their_sign_on_release() {
        let mut stroke = Stroke::default();
        assert_eq!(stroke.push(Phase::Began, 1., 2., false), Some((0., "pull")));
        assert_eq!(
            stroke.push(Phase::Changed, 0., 6., false),
            Some((-8., "move"))
        );
        assert_eq!(
            stroke.push(Phase::Ended, 0., 3., false),
            Some((-11., "end"))
        );
        assert_eq!(
            stroke.push(Phase::Began, 1., 5., false),
            Some((-5., "pull"))
        );
        assert_eq!(
            stroke.push(Phase::Changed, 0., 9., true),
            Some((0., "cancel"))
        );
        assert_eq!(stroke.push(Phase::Ended, 0., 0., false), None);
    }

    #[test]
    fn a_pull_keeps_its_axis_through_pauses_reversals_and_the_next_contact() {
        let mut stroke = Stroke::default();
        assert_eq!(
            stroke.push(Phase::Began, 0., -1., false),
            Some((0., "pull"))
        );
        assert_eq!(
            stroke.push(Phase::Changed, 1., -4., false),
            Some((5., "move"))
        );
        assert_eq!(stroke.push(Phase::Changed, 9., 0., false), None);
        assert_eq!(
            stroke.push(Phase::Changed, 0., -120., false),
            Some((125., "move"))
        );
        assert_eq!(
            stroke.push(Phase::Changed, 0., 48., false),
            Some((77., "move"))
        );
        assert_eq!(
            stroke.push(Phase::Ended, 0., -2., false),
            Some((79., "end"))
        );
        assert_eq!(stroke.push(Phase::Changed, 0., -88., false), None);
        assert_eq!(
            stroke.push(Phase::Began, 0., -12., false),
            Some((12., "pull"))
        );
        assert_eq!(
            stroke.push(Phase::Cancelled, 0., 0., false),
            Some((0., "cancel"))
        );
    }

    #[test]
    fn losing_a_stroke_or_pressing_a_modifier_cancels_once() {
        let mut stroke = Stroke::default();
        for (phase, modified) in [(Phase::Cancelled, false), (Phase::Changed, true)] {
            assert_eq!(
                stroke.push(Phase::Began, 10., 0., false),
                Some((10., "start"))
            );
            assert_eq!(stroke.push(phase, 0., 0., modified), Some((10., "cancel")));
            assert_eq!(stroke.push(Phase::Changed, 60., 0., false), None);
            assert_eq!(stroke.push(Phase::Ended, 0., 0., false), None);
        }
    }
}

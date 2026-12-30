//! WKWebView drops the scroll phases when it creates DOM wheel events.
//! Observe only the main window and leave its original scroll stream untouched.
use block2::RcBlock;
use objc2_app_kit::{
    NSEvent, NSEventMask, NSEventModifierFlags as Keys, NSEventPhase as Phase, NSWindow,
};
use std::{cell::Cell, ptr::NonNull};
use tauri::{Emitter, WebviewWindow};

pub struct Available;

#[derive(Default, Clone, Copy)]
struct Stroke {
    x: f64,
    y: f64,
    decided: bool,
}

impl Stroke {
    fn push(&mut self, phase: Phase, dx: f64, dy: f64) -> Option<f64> {
        if phase.contains(Phase::Began) {
            *self = Self::default();
        }
        if self.decided || !phase.intersects(Phase::Began | Phase::Changed) {
            return None;
        }
        self.x += dx;
        self.y += dy;
        if self.x.abs().max(self.y.abs()) < 44.0 {
            return None;
        }
        self.decided = true;
        (self.x.abs() > self.y.abs()).then(|| self.x.signum())
    }
}

pub fn observe(window: WebviewWindow) -> Option<impl FnOnce()> {
    // Called on the main thread at Ready. The NSWindow is owned by Tauri.
    let native = window.ns_window().ok()?.cast::<NSWindow>();
    let number = unsafe { native.as_ref()? }.windowNumber();
    let stroke = Cell::new(Stroke::default());
    let handler = RcBlock::new(move |ptr: NonNull<NSEvent>| {
        // AppKit lends the event for the duration of this callback.
        let event = unsafe { ptr.as_ref() };
        if event.windowNumber() == number && event.momentumPhase().is_empty() {
            let phase = event.phase();
            let dx = -event.scrollingDeltaX();
            let dy = -event.scrollingDeltaY();
            let modified = event
                .modifierFlags()
                .intersects(Keys::Control | Keys::Option | Keys::Command);
            let turn = if phase.is_empty() {
                // A conventional mouse has no phases. Preserve pixel/line units.
                (dx.abs() > dy.abs()).then_some((dx, u8::from(!event.hasPreciseScrollingDeltas())))
            } else {
                let mut state = stroke.get();
                let page = state.push(phase, dx, dy);
                state.decided |= modified;
                stroke.set(state);
                page.map(|direction| (direction, 2))
            };
            if let Some((delta, mode)) = turn.filter(|_| !modified) {
                let point = event.locationInWindow();
                let _ = window.emit_to("main", "gallery:swipe", (point.x, point.y, delta, mode));
            }
        }
        ptr.as_ptr()
    });
    // The block always returns its original event. Remove the same token once
    // on the main thread, before Tauri tears down the window.
    let token = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &handler)?
    };
    Some(move || unsafe { NSEvent::removeMonitor(&token) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_stroke_decides_once_even_when_it_speeds_up_or_changes_direction() {
        let mut stroke = Stroke::default();
        assert_eq!(stroke.push(Phase::Began, 15., 1.), None);
        assert_eq!(stroke.push(Phase::Changed, 30., 1.), Some(1.));
        for x in [90., 12., 62., 80., -85.] {
            assert_eq!(stroke.push(Phase::Changed, x, 0.), None);
        }
        assert_eq!(stroke.push(Phase::Began, 60., 0.), Some(1.));
        assert_eq!(stroke.push(Phase::Began, -56., 0.), Some(-1.));
        assert_eq!(stroke.push(Phase::Began, 5., 70.), None);
        assert_eq!(stroke.push(Phase::Changed, 100., 0.), None);
    }
}

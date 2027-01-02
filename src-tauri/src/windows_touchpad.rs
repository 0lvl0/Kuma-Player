//! WebView2 wheel deltas carry no contact information. Only accept a pan
//! from two fingers on the foreground window's Precision Touchpad collection.
#[derive(Clone, Copy)]
struct Finger {
    id: u32,
    x: f64,
    y: f64,
}

type Update = (&'static str, f64);

#[derive(Default)]
struct Stroke {
    origin: Option<[Finger; 2]>,
    distance: Option<f64>,
    blocked: bool,
}

impl Stroke {
    fn reset(&mut self) -> Option<Update> {
        // Focus can return with both fingers already down.
        std::mem::take(self).distance.map(|y| ("cancel", y))
    }

    fn finish(&mut self, cancel: bool) -> Option<Update> {
        let previous = std::mem::take(self);
        self.blocked = cancel;
        previous
            .distance
            .map(|y| (if cancel { "cancel" } else { "end" }, y))
    }

    fn track(&mut self, mut fingers: [Finger; 2]) -> Option<Update> {
        if self.blocked {
            return None;
        }
        // Reports can reorder the contacts. A replacement is a new gesture.
        fingers.sort_by_key(|p| p.id);
        let [a, b] = fingers;
        let [from, to] = *self.origin.get_or_insert(fingers);
        if a.id == b.id || a.id != from.id || b.id != to.id {
            return self.finish(true);
        }
        let (ax, ay) = (a.x - from.x, a.y - from.y);
        let (bx, by) = (b.x - to.x, b.y - to.y);
        let (x, y) = ((ax + bx) / 2., (ay + by) / 2.);
        // A pinch or rotation changes the vector between the fingers.
        if (ax - bx).hypot(ay - by) > 15. + y.abs() * 0.22 {
            return self.finish(true);
        }
        if self.distance.is_none() {
            if x.abs().max(y.abs()) < 9. {
                return None;
            }
            if y.abs() < x.abs() * 1.3 || ay * by <= 0. {
                return self.finish(true);
            }
        }
        if self.distance == Some(y) {
            return None;
        }
        let phase = if self.distance.replace(y).is_some() {
            "move"
        } else {
            "start"
        };
        Some((phase, y))
    }
}

#[cfg(windows)]
pub use native::observe;

#[cfg(windows)]
mod native {
    use super::*;
    use std::cell::RefCell;
    use std::mem::{offset_of, size_of, size_of_val};
    use tauri::{Emitter, WebviewWindow};
    use windows::Win32::{
        Devices::HumanInterfaceDevice::*,
        Foundation::{HANDLE, HWND, LPARAM, LRESULT, POINT, WPARAM},
        UI::{
            Input::{
                KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT},
                *,
            },
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    };

    const PAD: RAWINPUTDEVICE = RAWINPUTDEVICE {
        usUsagePage: HID_USAGE_PAGE_DIGITIZER,
        usUsage: HID_USAGE_DIGITIZER_TOUCH_PAD,
        dwFlags: RAWINPUTDEVICE_FLAGS(0),
        hwndTarget: HWND(std::ptr::null_mut()),
    };

    struct Pad {
        handle: HANDLE,
        descriptor: Vec<u64>,
        links: Vec<u16>,
        scale: [f64; 2],
        pending: Option<(u32, Option<Finger>)>,
    }

    impl Pad {
        unsafe fn open(handle: HANDLE) -> Option<Self> {
            let mut len = 0;
            GetRawInputDeviceInfoW(Some(handle), RIDI_PREPARSEDDATA, None, &mut len);
            if len == 0 || len > 1024 * 1024 {
                return None;
            }
            let mut descriptor = vec![0u64; (len as usize).div_ceil(8)];
            if GetRawInputDeviceInfoW(
                Some(handle),
                RIDI_PREPARSEDDATA,
                Some(descriptor.as_mut_ptr().cast()),
                &mut len,
            ) != len
            {
                return None;
            }
            let data = PHIDP_PREPARSED_DATA(descriptor.as_ptr() as isize);
            let mut caps = HIDP_CAPS::default();
            if HidP_GetCaps(data, &mut caps) != HIDP_STATUS_SUCCESS
                || (caps.UsagePage, caps.Usage) != (PAD.usUsagePage, PAD.usUsage)
            {
                return None;
            }
            // Read the HID units once, so 10 mm gives about 110 CSS pixels
            // regardless of the sensor's resolution or the screen's DPI.
            let mut links = Vec::new();
            let mut scale = [0.; 2];
            for (i, axis) in [HID_USAGE_GENERIC_X, HID_USAGE_GENERIC_Y]
                .into_iter()
                .enumerate()
            {
                let mut values = [HIDP_VALUE_CAPS::default(); 5];
                let mut n = values.len() as u16;
                if HidP_GetSpecificValueCaps(
                    HidP_Input,
                    Some(1),
                    None,
                    Some(axis),
                    values.as_mut_ptr(),
                    &mut n,
                    data,
                ) != HIDP_STATUS_SUCCESS
                    || n == 0
                {
                    return None;
                }
                let v = values[0];
                if i == 0 {
                    links.extend(values[..n as usize].iter().map(|v| v.LinkCollection));
                    links.sort_unstable();
                }
                let mm = match v.Units {
                    0x11 => 10.,
                    0x13 => 25.4,
                    _ => return None,
                };
                let exponent = (v.UnitsExp << 28) as i32 >> 28;
                let physical = v.PhysicalMax as f64 - v.PhysicalMin as f64;
                let logical = v.LogicalMax as f64 - v.LogicalMin as f64;
                if physical <= 0. || logical <= 0. {
                    return None;
                }
                scale[i] = physical / logical * mm * 10f64.powi(exponent) * 11.;
            }
            Some(Self {
                handle,
                descriptor,
                links,
                scale,
                pending: None,
            })
        }

        unsafe fn read(
            &mut self,
            report: &mut [u8],
            stroke: &mut Stroke,
        ) -> Result<Option<Update>, ()> {
            let data = PHIDP_PREPARSED_DATA(self.descriptor.as_ptr() as isize);
            let value = |report: &[u8], link, page, usage| {
                let mut v = 0;
                (HidP_GetUsageValue(HidP_Input, page, link, usage, &mut v, data, report)
                    == HIDP_STATUS_SUCCESS)
                    .then_some(v)
                    .ok_or(())
            };
            let finger = |report: &mut [u8], link| {
                let mut flags = [0u16; 8];
                let mut len = flags.len() as u32;
                if HidP_GetUsages(
                    HidP_Input,
                    0x0d,
                    link,
                    flags.as_mut_ptr(),
                    &mut len,
                    data,
                    report,
                ) != HIDP_STATUS_SUCCESS
                {
                    return Err(());
                }
                if !flags.contains(&HID_USAGE_DIGITIZER_TIP_SWITCH) {
                    return Ok(None);
                }
                // Confidence is clear for palm or accidental contact.
                if !flags.contains(&0x47) {
                    return Err(());
                }
                Ok(Some(Finger {
                    id: value(report, link, 0x0d, 0x51)?,
                    x: value(report, link, 1, HID_USAGE_GENERIC_X)? as f64 * self.scale[0],
                    y: value(report, link, 1, HID_USAGE_GENERIC_Y)? as f64 * self.scale[1],
                }))
            };
            let count = value(report, None, 0x0d, 0x54)?;
            let pending = self.pending.take();
            if count == 2
                && [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
                    .iter()
                    .any(|key| GetKeyState(key.0.into()) < 0)
            {
                return Ok(stroke.finish(true));
            }
            let pair = match count {
                2 if self.links.len() >= 2 => [
                    finger(report, Some(self.links[0]))?,
                    finger(report, Some(self.links[1]))?,
                ],
                // Hybrid reports split a frame across two packets with the same scan time.
                2 => {
                    self.pending = Some((
                        value(report, None, 0x0d, 0x56)?,
                        finger(report, Some(self.links[0]))?,
                    ));
                    return Ok(None);
                }
                0 if pending.is_some() => {
                    let (time, first) = pending.ok_or(())?;
                    if value(report, None, 0x0d, 0x56)? != time {
                        return Err(());
                    }
                    [first, finger(report, Some(self.links[0]))?]
                }
                // Continuation packets from a rejected multi-contact frame
                // must not unlock that gesture.
                0 if stroke.blocked => return Ok(None),
                _ => return Ok(stroke.finish(count > 2)),
            };
            Ok(match pair {
                [Some(a), Some(b)] => stroke.track([a, b]),
                _ => stroke.finish(false),
            })
        }
    }

    #[derive(Default)]
    struct Input {
        pad: Option<Pad>,
        stroke: Stroke,
    }

    impl Input {
        unsafe fn read(&mut self, raw: HRAWINPUT, updates: &mut Vec<Update>) -> Option<()> {
            let mut buffer = [0u64; 256];
            let mut size = size_of_val(&buffer) as u32;
            let bytes = GetRawInputData(
                raw,
                RID_INPUT,
                Some(buffer.as_mut_ptr().cast()),
                &mut size,
                size_of::<RAWINPUTHEADER>() as u32,
            ) as usize;
            let start = offset_of!(RAWINPUT, data) + offset_of!(RAWHID, bRawData);
            if bytes <= start || bytes > size_of_val(&buffer) {
                return None;
            }
            // The initialized buffer is aligned for RAWINPUT, including its variable-length tail.
            let packet = buffer.as_ptr().cast::<RAWINPUT>().read();
            if packet.header.dwType != RIM_TYPEHID.0 {
                return Some(());
            }
            let device = packet.header.hDevice;
            if self.pad.as_ref().is_none_or(|pad| pad.handle != device) {
                if self.pad.is_some() {
                    updates.extend(self.stroke.finish(true));
                }
                self.pad = Pad::open(device);
            }
            let pad = self.pad.as_mut()?;
            let hid = packet.data.hid;
            let width = hid.dwSizeHid as usize;
            let total = width.checked_mul(hid.dwCount as usize)?;
            if width == 0 || total > bytes - start {
                return None;
            }
            let reports =
                std::slice::from_raw_parts_mut(buffer.as_mut_ptr().cast::<u8>().add(start), total);
            for report in reports.chunks_exact_mut(width) {
                updates.extend(pad.read(report, &mut self.stroke).ok()?);
            }
            Some(())
        }
    }

    // Only the main window installs this subclass, on its own UI thread.
    thread_local! { static WATCH: RefCell<Option<(WebviewWindow, Input)>> = const { RefCell::new(None) }; }

    unsafe fn detach(hwnd: HWND) {
        if WATCH.take().is_none() {
            return;
        }
        let _ = RemoveWindowSubclass(hwnd, Some(receive), 1);
        let _ = RegisterRawInputDevices(
            &[RAWINPUTDEVICE {
                dwFlags: RIDEV_REMOVE,
                ..PAD
            }],
            size_of::<RAWINPUTDEVICE>() as u32,
        );
    }

    unsafe extern "system" fn receive(
        hwnd: HWND,
        msg: u32,
        w: WPARAM,
        l: LPARAM,
        _: usize,
        _: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            detach(hwnd);
        } else if msg == WM_INPUT || (msg == WM_ACTIVATE && w.0 & 0xffff == 0) {
            let mut updates = Vec::new();
            let target = WATCH.with(|cell| {
                let mut state = cell.try_borrow_mut().ok()?;
                let (window, input) = state.as_mut()?;
                let mut point = POINT::default();
                if msg != WM_INPUT
                    || w.0 != 0
                    || GetForegroundWindow() != hwnd
                    || GetCursorPos(&mut point).is_err()
                    || GetAncestor(WindowFromPoint(point), GA_ROOT) != hwnd
                {
                    input.pad = None;
                    updates.extend(input.stroke.reset());
                } else if input.read(HRAWINPUT(l.0 as _), &mut updates).is_none() {
                    updates.extend(input.stroke.finish(true));
                }
                (!updates.is_empty()).then(|| window.clone())
            });
            if let Some(window) = target {
                for update in updates {
                    let _ = window.emit_to("main", "gallery:touchpad", update);
                }
            }
        }
        DefSubclassProc(hwnd, msg, w, l)
    }

    pub fn observe(window: &WebviewWindow, enabled: bool) {
        let Ok(hwnd) = window.hwnd() else { return };
        unsafe {
            if !enabled {
                return detach(hwnd);
            }
            // Do not override another component's registration, or request background input.
            let size = size_of::<RAWINPUTDEVICE>() as u32;
            let mut devices = [RAWINPUTDEVICE::default(); 32];
            let mut count = devices.len() as u32;
            if GetRegisteredRawInputDevices(Some(devices.as_mut_ptr()), &mut count, size)
                == u32::MAX
                || devices
                    .iter()
                    .any(|d| d.usUsagePage == PAD.usUsagePage && d.usUsage == PAD.usUsage)
                || !SetWindowSubclass(hwnd, Some(receive), 1, 0).as_bool()
            {
                return;
            }
            if RegisterRawInputDevices(
                &[RAWINPUTDEVICE {
                    hwndTarget: hwnd,
                    ..PAD
                }],
                size,
            )
            .is_err()
            {
                let _ = RemoveWindowSubclass(hwnd, Some(receive), 1);
                return;
            }
            WATCH.set(Some((window.clone(), Input::default())));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(x: f64, y: f64) -> [Finger; 2] {
        [
            Finger { id: 1, x, y },
            Finger {
                id: 2,
                x: x + 80.,
                y,
            },
        ]
    }

    #[test]
    fn both_directions_follow_contacts_and_stop_at_lift() {
        let mut stroke = Stroke::default();
        assert_eq!(stroke.track(pair(0., 0.)), None);
        assert_eq!(stroke.track(pair(1., 6.)), None);
        assert_eq!(stroke.track(pair(2., -30.)), Some(("start", -30.)));
        let mut reversed = pair(0., 115.);
        reversed.reverse();
        assert_eq!(stroke.track(reversed), Some(("move", 115.)));
        assert_eq!(stroke.finish(false), Some(("end", 115.)));
        assert_eq!(stroke.finish(false), None);
    }

    #[test]
    fn losing_focus_cancels_without_swallowing_the_next_contact() {
        let mut stroke = Stroke::default();
        for _ in 0..2 {
            assert_eq!(stroke.track(pair(0., 0.)), None);
            assert_eq!(stroke.track(pair(0., 115.)), Some(("start", 115.)));
            assert_eq!(stroke.reset(), Some(("cancel", 115.)));
        }
    }

    #[test]
    fn horizontal_pinch_and_interruption_cannot_turn_into_dismissal() {
        let mut stroke = Stroke::default();
        stroke.track(pair(0., 0.));
        assert_eq!(stroke.track(pair(20., 10.)), None);
        assert_eq!(stroke.track(pair(20., 150.)), None);
        assert_eq!(stroke.finish(false), None);
        for cancel in [true, false] {
            stroke.track(pair(0., 0.));
            assert_eq!(stroke.track(pair(0., 120.)), Some(("start", 120.)));
            let mut pinch = pair(0., 130.);
            pinch[1].x += 80.;
            let update = if cancel {
                stroke.finish(true)
            } else {
                stroke.track(pinch)
            };
            assert_eq!(update, Some(("cancel", 120.)));
            assert_eq!(stroke.track(pair(0., 200.)), None);
            assert_eq!(stroke.finish(false), None);
        }
    }
}

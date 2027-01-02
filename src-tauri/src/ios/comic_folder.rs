use std::{
    ffi::{c_char, c_void, CStr, CString},
    path::Path,
    sync::{Mutex, OnceLock},
};
use tokio::sync::oneshot;

type Picker = extern "C" fn(*mut c_void, u64, *const c_char);
static PICKER: OnceLock<Picker> = OnceLock::new();
static REQUEST: Mutex<Option<Request>> = Mutex::new(None);
const UNAVAILABLE: &str = "系统文件夹选择器不可用，请稍后重试。";

type Completion = Box<dyn FnOnce(Result<Option<&Path>, String>) + Send>;

struct Request {
    id: u64,
    complete: Completion,
}

#[no_mangle]
pub extern "C" fn kuma_register_comic_picker(picker: Picker) {
    let _ = PICKER.set(picker);
}

struct Active(u64);

impl Drop for Active {
    fn drop(&mut self) {
        take(self.0);
    }
}

pub(crate) async fn pick_folder<T: Send + 'static>(
    window: &tauri::WebviewWindow,
    exclude_from_backup: Option<&Path>,
    stage: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<Option<T>, String> {
    let picker = *PICKER.get().ok_or(UNAVAILABLE)?;
    let directory =
        CString::new(exclude_from_backup.map_or(&[][..], |p| p.as_os_str().as_encoded_bytes()))
            .map_err(|_| UNAVAILABLE)?;
    let id = rand::random();
    let (reply, result) = oneshot::channel();
    {
        let mut request = REQUEST.lock().map_err(|_| UNAVAILABLE)?;
        if request.is_some() {
            return Err(UNAVAILABLE.into());
        }
        *request = Some(Request {
            id,
            complete: Box::new(move |selection| {
                if !reply.is_closed() {
                    let _ = reply.send(selection.and_then(|path| path.map(stage).transpose()));
                }
            }),
        });
    }
    let _active = Active(id);
    if window
        .with_webview(move |view| picker(view.view_controller(), id, directory.as_ptr()))
        .is_err()
    {
        return Err(UNAVAILABLE.into());
    }
    result.await.map_err(|_| UNAVAILABLE)?
}

// UIKit may notify both a dismissal and a delegate. Consume each response
// exactly once, and never assign a stale one to the next import.
fn take(id: u64) -> Option<Request> {
    REQUEST.lock().ok()?.take_if(|r| r.id == id)
}

// Swift coordinates access on a background queue. Finish reading the selected
// tree synchronously before Swift releases its temporary security scope.
#[no_mangle]
unsafe extern "C" fn kuma_ios_comic_folder(id: u64, source: *const c_char, cancelled: bool) {
    let Some(request) = take(id) else { return };
    let result = if cancelled {
        Ok(None)
    } else if source.is_null() {
        Err("无法访问所选文件夹，请确认文件已下载并重新选择。".into())
    } else {
        // SAFETY: withCString supplies a NUL-terminated path for this call only.
        unsafe { CStr::from_ptr(source) }
            .to_str()
            .map_err(|_| UNAVAILABLE.to_string())
            .map(|path| Some(Path::new(path)))
    };
    (request.complete)(result);
}

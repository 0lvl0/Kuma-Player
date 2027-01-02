//! Explicit copies use the same authenticated, failover-aware read as playback,
//! but stream directly to a private temporary file without filling the LRU.
use super::*;
use crate::library::{self, offline::OfflinePlaybackFile};
use std::path::Path;
use tokio::io::AsyncWriteExt;

const RESERVE: u64 = 100 * 1024 * 1024;

// Check the file and its parents after releasing the catalog lock. A missing,
// truncated or redirected download must leave the original stream usable.
pub(crate) fn usable(file: &OfflinePlaybackFile) -> bool {
    library::offline::present(&file.path, file.size)
        && library::is_bound_path(Path::new(&file.path))
}

// Only called for a remote URL already authorized for this work and account.
pub(crate) fn playback_copy(
    core: &Core,
    scope: &str,
    work: &str,
    track: &Value,
) -> Option<OfflinePlaybackFile> {
    let file = {
        let db = core.db.lock().ok()?;
        library::offline::playback_file(&db, scope, work, track)
    };
    file.filter(usable)
}

pub(super) fn resolve(core: &Core, scope: &str, track: &Value) -> Option<Value> {
    if track["preferOffline"] != true {
        return None;
    }
    let file = playback_copy(core, scope, work_id(track)?, track)?;
    let url = core.media.indexed(file.work, Some(file.slot), &file.path);
    Some(json!({"url":url,"offline":true}))
}

#[cfg(unix)]
pub(crate) fn available(dir: &Path) -> Option<u64> {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let path = CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut info = MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the NUL-terminated path lives through the call. statvfs fills
    // the complete struct on success and the failure path never reads it.
    let stat = unsafe {
        if libc::statvfs(path.as_ptr(), info.as_mut_ptr()) != 0 {
            return None;
        }
        info.assume_init()
    };
    (stat.f_bavail as u64).checked_mul(stat.f_frsize as u64)
}

#[cfg(windows)]
pub(crate) fn available(dir: &Path) -> Option<u64> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let path: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: path is terminated and all optional unused outputs are null.
    let ok = unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut free, null_mut(), null_mut()) };
    (ok != 0).then_some(free)
}

pub(crate) fn check_space(dir: &Path, bytes: u64) -> Result<(), String> {
    if available(dir).is_some_and(|n| n < bytes.saturating_add(RESERVE)) {
        return Err("本机空间不足，需额外保留 100 MiB。请减少所选文件或清理空间。".into());
    }
    Ok(())
}

// Probe the original, not a potentially transcoded playback stream. Some
// servers implement GET but omit the length on HEAD or reject HEAD entirely.
pub(crate) async fn size(core: &Arc<Core>, scope: &str, track: &Value) -> Option<u64> {
    if let Some(size) = track["sizeBytes"].as_u64().filter(|n| *n > 0) {
        return Some(size);
    }
    let source = Remote::from_track(track["path"].as_str()?, scope, false, track);
    // Some object stores sign GET only. Give the range request its own
    // deadline even if a proxy stalls on HEAD.
    let timeout = std::time::Duration::from_secs(4);
    let head = stream::fetch(core, &source, None, Method::HEAD);
    if let Ok(head) = tokio::time::timeout(timeout, head).await {
        let head = head.ok()?;
        match head.status() {
            StatusCode::OK => {
                if !valid_size_headers(&head) {
                    return None;
                }
                if let Some(n) = declared_length(&head) {
                    return Some(n);
                }
            }
            StatusCode::FORBIDDEN
            | StatusCode::NOT_FOUND
            | StatusCode::METHOD_NOT_ALLOWED
            | StatusCode::NOT_IMPLEMENTED => {}
            _ => return None,
        }
    }
    // Read headers only, even if the server ignores Range and sends 200.
    let range = stream::fetch(core, &source, Some("bytes=0-0"), Method::GET);
    let response = tokio::time::timeout(timeout, range).await.ok()?.ok()?;
    if !valid_size_headers(&response) {
        return None;
    }
    match response.status() {
        StatusCode::OK => declared_length(&response),
        StatusCode::PARTIAL_CONTENT => match stream::partial_bounds(&response)? {
            (0, 0, total) => total.filter(valid_length),
            _ => None,
        },
        _ => None,
    }
}

fn valid_length(bytes: &u64) -> bool {
    (1..=9_007_199_254_740_991).contains(bytes)
}

fn valid_size_headers(response: &reqwest::Response) -> bool {
    let headers = response.headers();
    headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .all(|v| v.as_bytes().eq_ignore_ascii_case(b"identity"))
        && !headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(cache::error_document)
}

fn declared_length(response: &reqwest::Response) -> Option<u64> {
    let headers = response.headers();
    if headers.contains_key(header::CONTENT_RANGE) {
        return None;
    }
    headers
        .get(header::CONTENT_LENGTH)?
        .to_str()
        .ok()?
        .parse::<u64>()
        .ok()
        .filter(valid_length)
}

pub(crate) async fn save(
    core: &Arc<Core>,
    scope: &str,
    track: &Value,
    dir: &Path,
    progress: impl Fn(u64, Option<u64>),
) -> Result<(tempfile::TempPath, u64), String> {
    let url = track["path"].as_str().ok_or("缺少媒体地址。")?;
    let source = Remote::from_track(url, scope, false, track);
    let mut response = stream::fetch(core, &source, None, Method::GET)
        .await
        .map_err(|_| "无法读取文件，请检查网络和登录状态。")?;
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|s| s.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if response.status() != StatusCode::OK
        || response.headers().contains_key(header::CONTENT_RANGE)
        || mime.contains("html")
        || mime.contains("json")
    {
        return Err("服务器没有返回完整的媒体文件。".into());
    }
    let declared = track["sizeBytes"].as_u64().filter(|n| *n > 0);
    let expected = response.content_length().or(declared);
    let mismatch = "文件大小与目录不符，请回到作品详情点「刷新数据」后重试。";
    if declared.is_some() && expected != declared {
        return Err(mismatch.into());
    }
    check_space(dir, expected.unwrap_or_default())?;
    let (file, temp) = tempfile::Builder::new()
        .prefix(".kuma-part-")
        .tempfile_in(dir)
        .map_err(|_| "无法创建离线文件，请检查可用空间。")?
        .into_parts();
    let mut output =
        tokio::io::BufWriter::with_capacity(256 * 1024, tokio::fs::File::from_std(file));
    let mut written = 0u64;
    let mut next_check = 0;
    let io_error = "写入离线文件失败，请检查可用空间。";
    while let Some(bytes) = stream::chunk(core, &source, &mut response)
        .await
        .map_err(|_| "下载中断，已保存的完整文件可以继续使用。")?
    {
        if written + bytes.len() as u64 > next_check {
            if !source.active(core).await {
                return Err("来源已变更，请重新打开作品。".into());
            }
            let buffered = output.buffer().len() as u64;
            let minimum = bytes.len() as u64;
            let remaining = expected.map(|n| n.saturating_sub(written));
            let budget = available(dir).map(|n| n.saturating_sub(RESERVE + buffered));
            if budget.is_some_and(|n| n < remaining.unwrap_or(minimum).max(minimum)) {
                return Err("可用空间不足，已停止下载并保留完成的文件。".into());
            }
            next_check = written + budget.unwrap_or(u64::MAX).min(2 * 1024 * 1024);
        }
        written += bytes.len() as u64;
        if expected.is_some_and(|n| written > n) {
            return Err(mismatch.into());
        }
        output.write_all(&bytes).await.map_err(|_| io_error)?;
        progress(written, expected);
    }
    if written == 0 || expected.is_some_and(|n| written != n) {
        return Err(mismatch.into());
    }
    output.flush().await.map_err(|_| io_error)?;
    output.get_ref().sync_all().await.map_err(|_| io_error)?;
    check_space(dir, 0)?;
    Ok((temp, written))
}

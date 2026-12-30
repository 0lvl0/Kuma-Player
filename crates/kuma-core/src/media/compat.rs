//! WebKit cannot read Matroska directly. Keep just one seekable, temporary MP4,
//! created only when the user plays a compatible local MKV. The original stays read-only.
mod hevc;
pub(super) mod remote;
use super::{Body, Core, IntoResponse, Range, Response, StatusCode};
use std::os::unix::fs::FileExt;
use std::{
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};

struct Prepared {
    original: PathBuf,
    modified: SystemTime,
    size: u64,
    temporary: Option<Arc<File>>,
    format: Format,
}

#[derive(Clone, Copy)]
struct Format {
    tag: Option<u64>,
    mime: &'static str,
}

#[derive(Default)]
pub(super) struct LastVideo(Mutex<Option<Prepared>>);

pub(super) fn is_mkv(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mkv"))
}

impl LastVideo {
    fn open(&self, source: &Path) -> Result<(Arc<File>, Format), String> {
        let open = || {
            File::open(source)
                .map(Arc::new)
                .map_err(|_| "无法打开视频。".to_string())
        };
        let mut slot = self.0.lock().map_err(|_| "视频准备失败。")?;
        let metadata = source.metadata().map_err(|_| "无法访问原视频。")?;
        let modified = metadata.modified().map_err(|_| "无法读取视频信息。")?;
        if let Some(prior) = slot.as_ref() {
            if prior.original == source
                && prior.size == metadata.len()
                && prior.modified == modified
            {
                let file = match &prior.temporary {
                    Some(temp) => temp.clone(),
                    None => open()?,
                };
                return Ok((file, prior.format));
            }
        }
        *slot = None;
        if !is_mkv(source) {
            let file = open()?;
            let format = Format {
                mime: "video/mp4",
                tag: hevc::detect(&file, metadata.len()),
            };
            *slot = Some(Prepared {
                original: source.to_owned(),
                size: metadata.len(),
                modified,
                temporary: None,
                format,
            });
            return Ok((file, format));
        }
        let directory = tempfile::Builder::new()
            .prefix("kuma-movie-")
            .tempdir()
            .map_err(|_| "无法创建临时目录。")?;
        let destination = directory.path().join("media.mp4");
        use super::matroska::Container;
        let (path, mime) = match super::matroska::remux(source, &destination)? {
            Container::Mp4 => (destination.as_path(), "video/mp4"),
            Container::Webm => (source, "video/webm"),
        };
        let file = File::open(path).map_err(|_| "无法读取待播放的视频。")?;
        // An unlinked descriptor survives seeks, but no playable temporary copy
        // survives a force-quit. Concurrent range requests use independent offsets.
        directory.close().map_err(|_| "无法释放临时视频路径。")?;
        let file = Arc::new(file);
        let format = Format { mime, tag: None };
        *slot = Some(Prepared {
            original: source.to_owned(),
            modified,
            size: metadata.len(),
            temporary: (mime == "video/mp4").then(|| file.clone()),
            format,
        });
        Ok((file, format))
    }
}

pub(super) async fn serve(
    core: Arc<Core>,
    path: PathBuf,
    range: Option<&str>,
    head: bool,
) -> Response {
    let ready = tokio::task::spawn_blocking(move || core.media.video.open(&path)).await;
    let (file, format) = match ready {
        Ok(Ok(file)) => file,
        Ok(Err(e)) => return (StatusCode::UNPROCESSABLE_ENTITY, e).into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    play(file, format, range, head, None)
}
fn play(
    file: Arc<File>,
    Format { mime, tag }: Format,
    range: Option<&str>,
    head: bool,
    owner: Option<(Arc<Core>, super::Remote)>,
) -> Response {
    let Ok(meta) = file.metadata() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let total = meta.len();
    let Some(span) = Range::parse(range, total) else {
        return super::invalid_range(total);
    };
    if head {
        return span.response(total, mime, Body::empty());
    }
    let span = span.webkit_window(range, total, mime, head);
    let mut offset = span.start;
    let end = span.end;
    let stream = async_stream::stream! {
        while offset<=end{
            if let Some((core, remote)) = &owner {
                if !remote.active(core).await {
                    yield Err(std::io::Error::other("视频来源已切换。"));
                    break;
                }
            }
            let len=std::cmp::min(end-offset+1,256*1024) as usize;
            let reader=file.clone();
            let read=tokio::task::spawn_blocking(move||{
                let mut bytes=vec![0;len];
                reader.read_exact_at(&mut bytes,offset)?;
                if let Some(tag)=tag { hevc::patch(&mut bytes,offset,tag); }
                Ok::<_,std::io::Error>(bytes)
            }).await;
            match read{
                Ok(Ok(bytes))=>{yield Ok(bytes);offset+=len as u64;}
                _=>{yield Err(std::io::Error::other("临时视频读取失败。"));break}
            }
        }
    };
    span.response(total, mime, Body::from_stream(stream))
}

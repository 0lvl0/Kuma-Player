//! Native decoders receive the same short-lived loopback capabilities as the
//! web player. A prefix or a registered id alone does not authorize playback.
use super::{digest, kikoeru, Body, Core, Gateway, Remote, Response, Source, Uuid};
use crate::playback::Track;
use futures_util::StreamExt;
use rusqlite::{params, Connection};
use serde_json::Value;
use std::{
    future::Future,
    sync::{Arc, Weak},
};
use tokio::sync::watch;

#[cfg(test)]
mod tests;

#[derive(Clone)]
pub(super) struct Resource {
    pub source: Source,
    #[cfg(any(target_os = "ios", test))]
    pub vorbis: Option<Arc<super::vorbis::Session>>,
}

/// A decoder holds only its own audio and cover routes. Replacing it releases
/// the URLs without invalidating a WebView handle or a reader already in use.
pub(crate) struct NativeRoute {
    owner: Weak<Core>,
    id: String,
    _live: watch::Sender<()>,
    #[cfg(any(target_os = "ios", test))]
    vorbis: Option<Arc<super::vorbis::Session>>,
}

#[cfg(any(target_os = "ios", test))]
impl NativeRoute {
    pub(crate) fn decoder_failure(&self) -> Option<&'static str> {
        self.vorbis.as_ref()?.failure()
    }
}

impl Drop for NativeRoute {
    fn drop(&mut self) {
        if let Some(core) = self.owner.upgrade() {
            if let Ok(mut sources) = core.media.sources.write() {
                if matches!(sources.get(&self.id), Some(Source::Native(_, _))) {
                    sources.remove(&self.id);
                }
            }
        }
    }
}

impl Core {
    pub(crate) fn native_route(
        self: &Arc<Self>,
        path: &str,
        scope: Option<&str>,
        audio: bool,
        track: &Value,
    ) -> (String, NativeRoute) {
        // The route lives for one decoder. The source key used for cached
        // bytes, request coalescing and prefetch remains stable across loads.
        let (live, stop) = watch::channel(());
        let source = match scope {
            Some(scope) => {
                let mut remote = Remote::from_track(path, scope, audio, track);
                remote.native_stop = Some(stop.clone());
                Source::Remote(remote)
            }
            None => Source::Local(path.into()),
        };
        let name = super::track_name(track).unwrap_or_else(|| {
            if scope.is_some() {
                super::url_path(path)
            } else {
                path
            }
        });
        // Bind the conversion to this decoder's authorized handle, never to
        // a suffix chosen by an HTTP caller. The WebView keeps the original.
        #[cfg(any(target_os = "ios", test))]
        let vorbis = (audio
            && std::path::Path::new(name)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("ogg")))
        .then(|| Arc::new(super::vorbis::Session::new(stop.clone(), track)));
        #[cfg(any(target_os = "ios", test))]
        let name = if vorbis.is_some() { "file.wav" } else { name };
        let resource = Resource {
            source,
            #[cfg(any(target_os = "ios", test))]
            vorbis: vorbis.clone(),
        };
        let mut sources = self.media.source_writer();
        let id = loop {
            let key = digest("native", &Uuid::new_v4().simple().to_string());
            let id = if audio { key } else { format!("image{key}") };
            if !sources.contains_key(&id) {
                break id;
            }
        };
        sources.insert(id.clone(), Source::Native(Box::new(resource), stop));
        (
            self.media.route(&id, name),
            NativeRoute {
                owner: Arc::downgrade(self),
                id,
                _live: live,
                #[cfg(any(target_os = "ios", test))]
                vorbis,
            },
        )
    }
}

/// Drop this decoder's request even when it is still waiting on headers or
/// stalled on a later block. Shared downloads keep their other subscribers.
pub(super) async fn until_released(
    mut stop: watch::Receiver<()>,
    request: impl Future<Output = Response>,
) -> Option<Response> {
    let response = tokio::select! {
        biased;
        _ = stop.changed() => return None,
        result = request => result,
    };
    Some(response.map(|body| {
        Body::from_stream(body.into_data_stream().take_until(async move {
            let _ = stop.changed().await;
        }))
    }))
}

impl Gateway {
    /// Return the durable path only to the Rust session. Local files require a
    /// canonical gateway URL and a live catalog row belonging to this work.
    /// For a remote resource, also verify the grant against the queue's account.
    pub(crate) fn native_path(
        &self,
        db: &Connection,
        item: &Track,
        scope: Option<&str>,
        artwork: bool,
    ) -> Option<String> {
        let raw = if artwork {
            item.work.artwork.as_deref()?
        } else {
            &item.url
        };
        let prefix = self.prefix.get()?;
        let path = if let Some(route) = raw.strip_prefix(prefix) {
            let (id, file) = route.split_once('/')?;
            // Rebuild the canonical route. lookup() alone also accepts a suffix
            // with extra path segments, a query string or a different endpoint.
            if self.route(id, file) != raw {
                return None;
            }
            match self.source(id)? {
                Source::Local(path) if scope.is_none() => path.to_str()?.to_owned(),
                Source::Indexed(file) if scope.is_none() => file.resolve(self, db)?,
                Source::Cover(cover) if artwork => cover.resolve(db)?.url,
                Source::Remote(remote)
                    if remote.cache != artwork && scope == Some(remote.scope.as_str()) =>
                {
                    remote.url
                }
                _ => return None,
            }
        } else if scope.is_some() {
            raw.to_owned()
        } else {
            return None;
        };
        let allowed = if let Some(scope) = scope {
            kikoeru::playback_grant(db, &path, &item.work.work_id, scope)
        } else {
            local_grant(
                db,
                &item.work.work_id,
                &path,
                artwork,
                item.kind(),
                &item.relative_path,
            )
        };
        allowed.then_some(path)
    }
}

pub(super) fn local_grant(
    db: &Connection,
    work: &str,
    path: &str,
    artwork: bool,
    kind: &str,
    relative: &str,
) -> bool {
    db.prepare_cached(
        "SELECT EXISTS(
           SELECT 1 FROM works w JOIN readable_local_roots r ON w.root_id=r.id
           WHERE w.stable_id=?1
           AND ((?3 AND w.cover_path=?2) OR EXISTS(
             SELECT 1 FROM media_files f WHERE f.work_id=w.id AND f.path=?2
               AND f.type=?4 AND (?3 OR f.relative_path=?5)
           )))",
    )
    .and_then(|mut stmt| {
        stmt.query_row(
            params![
                work,
                path,
                artwork,
                if artwork { "image" } else { kind },
                relative
            ],
            |row| row.get(0),
        )
    })
    .unwrap_or(false)
}

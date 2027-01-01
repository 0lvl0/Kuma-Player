use super::{
    attach_all, current, parse_work, request, verify, Core, Profile, CHANGED, INVALID, OVERSIZED,
};
use crate::services::history;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::{
    collections::{HashMap, HashSet},
    sync::MutexGuard,
};

// The raw catalog holds only validated, source-scoped works with relative NAS
// endpoints. A search must not consume or reset the normal browsing cursor.
#[derive(Default)]
pub(in crate::services) struct Catalog {
    works: HashMap<String, Cached>,
    indexed: HashSet<String>,
    feed: Feed,
    page_revision: u64,
    index_revision: u64,
    last_index_commit: u64,
}

// Browsing and index requests run independently. Keep their cursors separate,
// but compare request order for a work returned by both during a refresh.
struct Cached {
    revision: u64,
    work: Arc<Value>,
    // A transient database failure must not make an unchanged refresh
    // skip repairing the offline history snapshot.
    history_dirty: bool,
}

impl Catalog {
    fn next_revision(&self) -> u64 {
        self.page_revision.max(self.index_revision) + 1
    }

    pub(in crate::services) fn get(&self, id: &str) -> Option<&Value> {
        self.works.get(id).map(|entry| entry.work.as_ref())
    }

    pub(in crate::services) fn clear(&mut self) {
        self.works = HashMap::new();
        self.indexed = HashSet::new();
        self.feed = Feed::default();
        self.page_revision += 1;
        self.index_revision += 1;
        self.last_index_commit = 0;
    }
}

fn catalog<'a>(core: &'a Core, profile: &Profile) -> Result<MutexGuard<'a, Catalog>, String> {
    let saved = core.services.catalog.lock().map_err(|_| CHANGED)?;
    current(core, profile)?;
    Ok(saved)
}

#[derive(Default)]
struct Feed {
    next: Option<String>,
    cursors: HashSet<String>,
    ids: HashSet<String>,
    total: Option<u64>,
    cursor_bytes: usize,
}

struct Page {
    items: Vec<Value>,
    ids: HashSet<String>,
    next: Option<String>,
}

impl Feed {
    // Check the entire batch before advancing, so a failed request is retryable.
    fn accept(&mut self, page: Page) -> Result<Vec<Value>, String> {
        // Same item ceiling as a full index (1000 pages of 200). Bound
        // opaque cursors independently when a server returns tiny pages.
        let bytes = page.next.as_ref().map_or(0, String::len);
        if self.ids.len() + page.ids.len() > 200_000
            || self.cursor_bytes + bytes > 8 << 20
            || page.next.as_ref().is_some_and(|s| self.cursors.contains(s))
            || !self.ids.is_disjoint(&page.ids)
        {
            return Err(INVALID.into());
        }
        if let Some(next) = &page.next {
            self.cursor_bytes += bytes;
            self.cursors.insert(next.clone());
        }
        self.next = page.next;
        self.ids.extend(page.ids);
        Ok(page.items)
    }
}

async fn fetch(
    core: &Arc<Core>,
    p: &Profile,
    limit: &mut usize,
    cursor: Option<&str>,
) -> Result<Page, String> {
    let cursor = cursor.map(|s| {
        url::form_urlencoded::Serializer::new(String::new())
            .append_pair("cursor", s)
            .finish()
    });
    // Large image sets can exceed the JSON cap. Only a local size limit is
    // retryable here. Keep the cursor unchanged and stop at a single work.
    let data = loop {
        let mut path = format!("/api/works?limit={limit}");
        if let Some(cursor) = &cursor {
            path.push('&');
            path.push_str(cursor);
        }
        match request(core, p, &path, true).await {
            Err(error) if error == OVERSIZED && *limit > 1 => *limit /= 2,
            result => break result?,
        }
    };
    let raw = data["items"]
        .as_array()
        .filter(|rows| rows.len() <= *limit)
        .ok_or(INVALID)?;
    let next = match &data["nextCursor"] {
        Value::Null => None,
        Value::String(s)
            if !raw.is_empty()
                && !s.trim().is_empty()
                && s.len() <= 4096
                && !s.chars().any(char::is_control)
                && !s.contains(&p.token) =>
        {
            Some(s.clone())
        }
        _ => return Err(INVALID.into()),
    };
    let mut ids = HashSet::with_capacity(raw.len());
    let mut items = Vec::with_capacity(raw.len());
    for item in raw {
        let work = parse_work(item, p)?;
        if !ids.insert(work["id"].as_str().ok_or(INVALID)?.to_owned()) {
            return Err(INVALID.into());
        }
        items.push(work);
    }
    Ok(Page { items, ids, next })
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum Query {
    Page {
        limit: usize,
        cursor: Option<String>,
    },
    Index {},
    Selection {
        ids: Vec<String>,
    },
}

pub(super) async fn list(
    core: &Arc<Core>,
    p: &Profile,
    mut payload: Value,
) -> Result<Value, String> {
    if payload.is_null() || payload.as_object().is_some_and(|obj| obj.is_empty()) {
        return full(core, p, false).await;
    }
    let params = payload.as_object_mut().ok_or(INVALID)?;
    if params.remove("sourceId").as_ref().and_then(Value::as_str) != Some(&p.id) {
        return Err(CHANGED.into());
    }
    if params.get("mode").and_then(Value::as_str) == Some("page") && !params.contains_key("cursor")
    {
        return Err(INVALID.into());
    }
    match serde_json::from_value(payload).map_err(|_| INVALID)? {
        Query::Page {
            limit: limit @ (12 | 20 | 40 | 60),
            cursor,
        } => page(core, p, limit, cursor.as_deref()).await,
        Query::Index {} => full(core, p, true).await,
        Query::Selection { ids } if ids.len() <= 60 => {
            let p = p.clone();
            core.blocking(move |core| selection(core, &p, ids)).await
        }
        _ => Err(INVALID.into()),
    }
}

async fn page(
    core: &Arc<Core>,
    p: &Profile,
    mut limit: usize,
    cursor: Option<&str>,
) -> Result<Value, String> {
    let profile = p.clone();
    let requested = cursor.map(str::to_owned);
    let revision = core
        .blocking(move |core| {
            let mut saved = catalog(core, &profile)?;
            if requested.is_some() && requested != saved.feed.next {
                return Err(INVALID.into());
            }
            saved.page_revision = saved.next_revision();
            Ok(saved.page_revision)
        })
        .await?;
    let total = if cursor.is_none() {
        verify(core, p, true).await?
    } else {
        None
    };
    let mut batch = fetch(core, p, &mut limit, cursor).await?;
    let first = cursor.is_none();
    let profile = p.clone();
    core.blocking(move |core| {
        let p = &profile;
        let (mut items, next, total) = {
            let mut saved = catalog(core, p)?;
            if revision != saved.page_revision {
                return Err(CHANGED.into());
            }
            let superseded = saved.last_index_commit > revision;
            if superseded {
                for work in &mut batch.items {
                    if let Some(newer) = saved.get(work["id"].as_str().ok_or(INVALID)?) {
                        *work = newer.clone();
                    }
                }
            }
            let mut items = batch.items.clone();
            history::merge(core, p, &mut items)?;
            let fresh = if first {
                let mut feed = Feed {
                    total,
                    ..Feed::default()
                };
                let items = feed.accept(batch)?;
                let Catalog { works, indexed, .. } = &mut *saved;
                works.retain(|id, _| indexed.contains(id));
                saved.feed = feed;
                items
            } else {
                saved.feed.accept(batch)?
            };
            // Preserve the independent cursor and page shape, but never let
            // an older response reinsert rows a completed index has removed.
            if !superseded {
                let history_dirty = history::refresh_snapshots(core, p, fresh.iter()).is_err();
                for work in fresh {
                    let id = work["id"].as_str().ok_or(INVALID)?;
                    saved.works.insert(
                        id.to_owned(),
                        Cached {
                            revision,
                            work: Arc::new(work),
                            history_dirty,
                        },
                    );
                }
            }
            (items, saved.feed.next.clone(), saved.feed.total)
        };
        attach_all(core, p, &mut items)?;
        let mut result = json!({"nextCursor":next, "totalCount":total});
        result["items"] = Value::Array(items);
        Ok(result)
    })
    .await
}

fn selection(core: &Core, p: &Profile, ids: Vec<String>) -> Result<Value, String> {
    let mut items = Vec::with_capacity(ids.len());
    {
        let saved = catalog(core, p)?;
        let mut seen = HashSet::new();
        for id in &ids {
            if !seen.insert(id) {
                return Err(INVALID.into());
            }
            if let Some(work) = saved.get(id) {
                items.push(work.clone());
            }
        }
    }
    history::merge(core, p, &mut items)?;
    attach_all(core, p, &mut items)?;
    Ok(Value::Array(items))
}

pub(super) fn index_entry(work: &Value) -> Result<Value, String> {
    let mut entry = Value::Object(serde_json::Map::new());
    for (key, value) in work.as_object().ok_or(INVALID)? {
        match key.as_str() {
            "coverPath" | "mediaFiles" | "subtitleFiles" => (),
            "metadataJson" => {
                for (field, data) in value.as_object().ok_or(INVALID)? {
                    if field != "voiceComicDurationsMs" {
                        entry["metadataJson"][field] = data.clone();
                    }
                }
            }
            _ => entry[key] = value.clone(),
        }
    }
    entry["coverPath"] = Value::Null;
    entry["subtitleFiles"] = json!([]);
    entry["mediaFiles"] = Value::Array(
        work["mediaFiles"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .filter(|file| file["type"] == "video")
            .map(|file| json!({"id":file["id"],"type":"video"}))
            .collect(),
    );
    Ok(entry)
}

// Stream the index one validated page at a time. Route registration and history
// reads are deferred to selection. An interrupted refresh leaves the old catalog
// usable and stages only changed originals, not a second copy of the library.
async fn full(core: &Arc<Core>, p: &Profile, index: bool) -> Result<Value, String> {
    let profile = p.clone();
    let revision = core
        .blocking(move |core| {
            let mut saved = catalog(core, &profile)?;
            saved.index_revision = saved.next_revision();
            Ok(saved.index_revision)
        })
        .await?;
    let expected = verify(core, p, true).await?;
    let mut feed = Feed::default();
    let mut staged = Vec::new();
    let mut output = Vec::new();
    let mut limit = 200;
    for _ in 0..1000 {
        let batch = fetch(core, p, &mut limit, feed.next.as_deref()).await?;
        let items = feed.accept(batch)?;
        let profile = p.clone();
        (staged, output) = core
            .blocking(move |core| {
                let saved = catalog(core, &profile)?;
                if saved.index_revision != revision {
                    return Err(CHANGED.into());
                }
                for work in items {
                    let id = work["id"].as_str().ok_or(INVALID)?;
                    // Retain a shared reference for unchanged originals. Even
                    // indexed rows can be replaced while later pages load.
                    let cached = saved
                        .works
                        .get(id)
                        .filter(|entry| entry.work.as_ref() == &work)
                        .map(|entry| Arc::clone(&entry.work));
                    if index {
                        output.push(index_entry(&work)?);
                        staged.push(cached.unwrap_or_else(|| Arc::new(work)));
                    } else {
                        staged.push(cached.unwrap_or_else(|| Arc::new(work.clone())));
                        output.push(work);
                    }
                }
                Ok((staged, output))
            })
            .await?;
        if feed.next.is_none() {
            // An incomplete or changing index is not evidence of removal.
            if expected.is_some_and(|total| total != feed.ids.len() as u64) {
                return Err(INVALID.into());
            }
            let profile = p.clone();
            return core
                .blocking(move |core| {
                    let p = &profile;
                    let mut saved = catalog(core, p)?;
                    if saved.index_revision != revision {
                        return Err(CHANGED.into());
                    }
                    // Reconcile both the response and pending writes. An older
                    // page can complete mid-scan, or a newer one can win first.
                    let mut updates = Vec::new();
                    for (work, row) in staged.into_iter().zip(&mut output) {
                        let id = work["id"].as_str().ok_or(INVALID)?;
                        if let Some(entry) = saved.works.get(id) {
                            if !entry.history_dirty && Arc::ptr_eq(&entry.work, &work) {
                                continue;
                            }
                            if entry.revision > revision {
                                *row = if index {
                                    index_entry(&entry.work)?
                                } else {
                                    entry.work.as_ref().clone()
                                };
                                continue;
                            }
                        }
                        updates.push(work);
                    }
                    if !index {
                        history::merge(core, p, &mut output)?;
                    }
                    let history_dirty =
                        history::refresh_snapshots(core, p, updates.iter().map(Arc::as_ref))
                            .is_err();
                    let Catalog {
                        works,
                        feed: browsing,
                        ..
                    } = &mut *saved;
                    works.retain(|id, entry| {
                        feed.ids.contains(id)
                            || (entry.revision > revision && browsing.ids.contains(id))
                    });
                    for work in updates {
                        let id = work["id"].as_str().ok_or(INVALID)?;
                        works.insert(
                            id.to_owned(),
                            Cached {
                                revision,
                                work,
                                history_dirty,
                            },
                        );
                    }
                    saved.indexed = feed.ids;
                    saved.last_index_commit = revision;
                    drop(saved);
                    if !index {
                        attach_all(core, p, &mut output)?;
                    }
                    Ok(Value::Array(output))
                })
                .await;
        }
    }
    Err(INVALID.into())
}

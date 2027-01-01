use super::{attach_all, current, parse_work, request, verify, Core, Profile, CHANGED, INVALID};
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
    pub(super) works: HashMap<String, Value>,
    indexed: HashSet<String>,
    feed: Feed,
    page_revision: u64,
    index_revision: u64,
}

impl Catalog {
    pub(in crate::services) fn clear(&mut self) {
        self.works = HashMap::new();
        self.indexed = HashSet::new();
        self.feed = Feed::default();
        self.page_revision += 1;
        self.index_revision += 1;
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
    limit: usize,
    cursor: Option<&str>,
) -> Result<Page, String> {
    let mut path = format!("/api/works?limit={limit}");
    if let Some(cursor) = cursor {
        path.push('&');
        path.push_str(
            &url::form_urlencoded::Serializer::new(String::new())
                .append_pair("cursor", cursor)
                .finish(),
        );
    }
    let data = request(core, p, &path, true).await?;
    let raw = data["items"]
        .as_array()
        .filter(|rows| rows.len() <= limit)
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
    limit: usize,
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
            saved.page_revision += 1;
            Ok(saved.page_revision)
        })
        .await?;
    let total = if cursor.is_none() {
        verify(core, p, true).await?
    } else {
        None
    };
    let batch = fetch(core, p, limit, cursor).await?;
    let first = cursor.is_none();
    let profile = p.clone();
    core.blocking(move |core| {
        let p = &profile;
        let mut items = batch.items.clone();
        history::merge(core, p, &mut items)?;
        let (next, total) = {
            let mut saved = catalog(core, p)?;
            if revision != saved.page_revision {
                return Err(CHANGED.into());
            }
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
            // The page cursor has advanced. A read-only history database must
            // not prevent browsing this page or fetching the next one.
            let _ = history::refresh_snapshots(core, p, fresh.iter());
            for work in fresh {
                saved
                    .works
                    .insert(work["id"].as_str().ok_or(INVALID)?.to_owned(), work);
            }
            (saved.feed.next.clone(), saved.feed.total)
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
            if let Some(work) = saved.works.get(id) {
                items.push(work.clone());
            }
        }
    }
    history::merge(core, p, &mut items)?;
    attach_all(core, p, &mut items)?;
    Ok(Value::Array(items))
}

fn index_entry(work: &Value) -> Result<Value, String> {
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
            saved.index_revision += 1;
            Ok(saved.index_revision)
        })
        .await?;
    verify(core, p, true).await?;
    let mut feed = Feed::default();
    let mut updates = HashMap::new();
    let mut output = Vec::new();
    for _ in 0..1000 {
        let batch = fetch(core, p, 200, feed.next.as_deref()).await?;
        let items = feed.accept(batch)?;
        let profile = p.clone();
        (updates, output) = core
            .blocking(move |core| {
                let saved = catalog(core, &profile)?;
                if saved.index_revision != revision {
                    return Err(CHANGED.into());
                }
                for work in items {
                    let id = work["id"].as_str().ok_or(INVALID)?;
                    // A concurrent first-page refresh may evict a browsing-only
                    // entry. Keep it staged until this index is committed.
                    let changed = !saved.indexed.contains(id) || saved.works.get(id) != Some(&work);
                    if index {
                        output.push(index_entry(&work)?);
                        if changed {
                            updates.insert(id.to_owned(), work);
                        }
                    } else {
                        if changed {
                            updates.insert(id.to_owned(), work.clone());
                        }
                        output.push(work);
                    }
                }
                Ok((updates, output))
            })
            .await?;
        if feed.next.is_none() {
            let profile = p.clone();
            return core
                .blocking(move |core| {
                    let p = &profile;
                    if !index {
                        history::merge(core, p, &mut output)?;
                        attach_all(core, p, &mut output)?;
                    }
                    let mut saved = catalog(core, p)?;
                    if saved.index_revision != revision {
                        return Err(CHANGED.into());
                    }
                    let _ = history::refresh_snapshots(core, p, updates.values());
                    let Catalog {
                        works,
                        feed: browsing,
                        ..
                    } = &mut *saved;
                    works.retain(|id, _| feed.ids.contains(id) || browsing.ids.contains(id));
                    works.extend(updates);
                    saved.indexed = feed.ids;
                    Ok(Value::Array(output))
                })
                .await;
        }
    }
    Err(INVALID.into())
}

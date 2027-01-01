//! ASMR.ONE metadata for Kikoeru's native syncer. Only public file URLs
//! from a fresh, validated tree can be passed to the destination server.
use crate::{
    kikoeru,
    services::{nas::work_id, read_bytes, ReadError, MAX_SAFE_INTEGER},
    Core,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use unicode_normalization::UnicodeNormalization;
use url::Url;

const MAX_ENTRIES: usize = 50_000;
const MAX_METADATA: usize = 16 * 1024 * 1024;
const LIMIT: &str = "作品文件清单超过 50000 项或目录深度超过 32 层。";
const INVALID: &str = "ASMR.ONE 返回的作品文件清单无效，请重新预览。";
const MISMATCH: &str = "ASMR.ONE 返回的作品或文件编号与所选作品不一致，已停止下载。";

pub(super) struct Selection {
    pub(super) title: String,
    pub(super) tree: Value,
    pub(super) paths: Vec<String>,
    pub(super) bytes: u64,
}

pub(super) async fn preview(core: &Arc<Core>, source: &Value) -> Result<Value, String> {
    Ok(fetch(core, source).await?.preview())
}

pub(super) async fn prepare(
    core: &Arc<Core>,
    source: &Value,
    input: &Value,
) -> Result<Selection, String> {
    fetch(core, source).await?.select(input)
}

// Never reuse the player's authenticated playback grants: Kikoeru downloads
// these files independently and can include the URLs in its own task logs.
async fn metadata(core: &Core, url: String) -> Result<Value, String> {
    let response = core
        .http
        .get(url)
        .timeout(Duration::from_secs(30))
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .map_err(|_| "无法连接 ASMR.ONE，请检查网络或切换线路。")?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!(
            "无法从 ASMR.ONE 读取公开作品信息（HTTP {}）。",
            response.status().as_u16()
        ));
    }
    let bytes = read_bytes(response, MAX_METADATA)
        .await
        .map_err(|e| match e {
            ReadError::Limit => "ASMR.ONE 作品文件清单过大。",
            ReadError::Network(_) => "从 ASMR.ONE 读取作品信息时连接中断。",
        })?;
    serde_json::from_slice(&bytes).map_err(|_| INVALID.to_owned())
}

fn origin(source: &Value) -> Result<(&str, String, u32), String> {
    let base = source["sourceUrl"]
        .as_str()
        .filter(|s| kikoeru::is_asmr(s))
        .ok_or(INVALID)?;
    let code = work_id(&source["workId"])?;
    let number = code[2..].parse::<u32>().map_err(|_| INVALID)?;
    Ok((base, code, number))
}

async fn fetch(core: &Arc<Core>, source: &Value) -> Result<Manifest, String> {
    let (base, _, id) = origin(source)?;
    let (work, tracks) = tokio::try_join!(
        metadata(core, format!("{base}/api/work/{id}")),
        metadata(core, format!("{base}/api/tracks/{id}?v=2")),
    )?;
    build(source, &work, &tracks)
}

fn validate_owner(owner: &Value, code: &str, id: u32) -> Result<(), String> {
    if !owner.is_object() {
        return Err(MISMATCH.into());
    }
    for key in ["id", "work_id"] {
        if let Some(v) = owner.get(key) {
            let number = v.as_u64().or_else(|| {
                let s = v
                    .as_str()
                    .filter(|s| s.len() <= 10 && s.bytes().all(|b| b.is_ascii_digit()))?;
                s.parse().ok()
            });
            if number != Some(u64::from(id)) {
                return Err(MISMATCH.into());
            }
        }
    }
    if let Some(v) = owner.get("source_id") {
        if work_id(v)? != code {
            return Err(MISMATCH.into());
        }
    }
    Ok(())
}

// Kikoeru joins these names to its own root. Use the same portable names
// everywhere. Windows syncer also silently strips '#' from file names.
fn component(value: &Value) -> Result<&str, String> {
    let name = value.as_str().ok_or(INVALID)?;
    let device = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let port = device
        .strip_prefix("COM")
        .or_else(|| device.strip_prefix("LPT"));
    if name.is_empty()
        || name.len() > 240
        || name.ends_with([' ', '.'])
        || name
            .chars()
            .any(|c| c.is_control() || r#"/\:*?"<>|#"#.contains(c))
        || name.eq_ignore_ascii_case("temp_downloading_kikoeru")
        || matches!(
            device.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || port.is_some_and(|p| {
            matches!(
                p,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        return Err("作品包含不安全或不兼容的文件名，无法按原名保存到 Kikoeru。".into());
    }
    Ok(name)
}

fn address(base: &str, node: &Value) -> Result<String, String> {
    let invalid = "作品包含无效或未经许可的媒体地址，已停止下载。";
    let raw = node["mediaDownloadUrl"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| node["mediaStreamUrl"].as_str())
        .ok_or(invalid)?;
    if raw.len() > 16_384
        || !raw.starts_with("https://")
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return Err(invalid.into());
    }
    let url = Url::parse(raw).map_err(|_| invalid)?;
    if !kikoeru::is_allowed_resource(base, url.as_str())
        || url.fragment().is_some()
        || url.query_pairs().any(|(name, _)| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "token" | "authorization" | "access_token" | "auth_token" | "password" | "cookie"
            )
        })
    {
        return Err(invalid.into());
    }
    Ok(url.into())
}

struct Entry {
    path: String,
    size: Option<u64>,
    file: Option<Value>,
}

struct Manifest {
    source: Value,
    title: String,
    entries: Vec<Entry>,
    id: String,
    bytes: u64,
    unknown: usize,
}

fn build(source: &Value, metadata: &Value, tracks: &Value) -> Result<Manifest, String> {
    let (base, code, id) = origin(source)?;
    if metadata.get("id").is_none() {
        return Err(MISMATCH.into());
    }
    validate_owner(metadata, &code, id)?;
    let title = metadata["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&code)
        .chars()
        .take(500)
        .collect();
    let mut entries: Vec<Entry> = Vec::new();
    let mut paths = HashSet::new();
    let mut signatures = Vec::new();
    let mut bytes = 0u64;
    let mut unknown = 0;
    let mut path_bytes = 0;
    let roots = tracks.as_array().ok_or(INVALID)?;
    if roots.len() > MAX_ENTRIES {
        return Err(LIMIT.into());
    }
    let mut stack: Vec<_> = roots.iter().rev().map(|v| (v, None::<usize>, 0)).collect();
    while let Some((node, parent, depth)) = stack.pop() {
        if depth > 32 {
            return Err(LIMIT.into());
        }
        let name = component(&node["title"])?;
        let path = match parent {
            Some(index) => format!("{}/{name}", entries[index].path),
            None => name.to_owned(),
        };
        // A compact tree can expand to many copies of a long parent prefix.
        path_bytes += path.len();
        if path_bytes > MAX_METADATA {
            return Err("作品文件清单展开后过大，无法安全预览。".into());
        }
        if path.len() > 3000
            || !paths.insert(path.nfc().flat_map(char::to_uppercase).collect::<String>())
        {
            return Err("作品包含重名或过长的文件路径，已停止下载。".into());
        }
        let kind = node["type"].as_str().ok_or(INVALID)?;
        let mut size = None;
        let file = if kind == "folder" {
            let children = node["children"].as_array().ok_or(INVALID)?;
            if entries.len() + 1 + stack.len() + children.len() > MAX_ENTRIES {
                return Err(LIMIT.into());
            }
            stack.extend(
                children
                    .iter()
                    .rev()
                    .map(|v| (v, Some(entries.len()), depth + 1)),
            );
            None
        } else {
            if let Some(owner) = node.get("work") {
                validate_owner(owner, &code, id)?;
            }
            if node.get("work_id").is_some() {
                validate_owner(&json!({"work_id":node["work_id"]}), &code, id)?;
            }
            if !node["size"].is_null() {
                let n = node["size"].as_u64().ok_or(INVALID)?;
                bytes = bytes
                    .checked_add(n)
                    .filter(|n| *n <= MAX_SAFE_INTEGER)
                    .ok_or(INVALID)?;
                size = Some(n);
            } else {
                unknown += 1;
            }
            for (field, len) in [("sha256", 64), ("md5", 32)] {
                if !node[field].is_null()
                    && !node[field]
                        .as_str()
                        .is_some_and(|s| s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err(INVALID.into());
                }
            }
            let kind = match kind {
                "audio" | "video" | "image" | "text" => kind,
                _ => "other",
            };
            Some(json!({"title":name,"type":kind,"mediaDownloadUrl":address(base,node)?}))
        };
        // Stable across reordering, refreshed signed URLs, and title edits.
        let stamp = (
            &path,
            kind,
            size,
            &node["hash"],
            &node["sha256"],
            &node["md5"],
        );
        signatures.push(Sha256::digest(
            serde_json::to_vec(&stamp).map_err(|_| INVALID)?,
        ));
        entries.push(Entry { path, size, file });
    }
    if !entries.iter().any(|e| e.file.is_some()) {
        return Err("作品没有可下载文件。".into());
    }
    signatures.sort_unstable();
    let mut hash = Sha256::new().chain_update(base).chain_update(&code);
    for stamp in signatures {
        hash.update(stamp)
    }
    Ok(Manifest {
        source: source.clone(),
        title,
        entries,
        id: hex::encode(hash.finalize()),
        bytes,
        unknown,
    })
}

impl Manifest {
    fn preview(&self) -> Value {
        let entries: Vec<_> = self
            .entries
            .iter()
            .map(|e| {
                json!({
                    "path":e.path,"size":e.size,"type":if e.file.is_some(){"file"}else{"directory"}
                })
            })
            .collect();
        let mut preview = json!({
            "sourceUrl":self.source["sourceUrl"], "workId":self.source["workId"],
            "title":self.title, "manifestId":self.id,
            "totalFiles":self.entries.iter().filter(|e|e.file.is_some()).count(),
            "totalBytes":self.bytes, "unknownSizeFiles":self.unknown
        });
        preview["entries"] = Value::Array(entries);
        preview
    }

    fn select(self, input: &Value) -> Result<Selection, String> {
        let invalid = "文件选择无效，请重新预览并选择下载范围。";
        let mut selected = HashSet::new();
        match (input.get("manifestId"), input.get("selectedPaths")) {
            (None, None) => (),
            (Some(id), Some(paths)) => {
                if id.as_str() != Some(self.id.as_str()) {
                    return Err("作品文件清单已变化，请重新预览并确认下载范围。".into());
                }
                let paths = paths
                    .as_array()
                    .filter(|p| !p.is_empty() && p.len() <= MAX_ENTRIES)
                    .ok_or(invalid)?;
                for path in paths {
                    if !selected.insert(path.as_str().ok_or(invalid)?) {
                        return Err(invalid.into());
                    }
                }
                if self
                    .entries
                    .iter()
                    .filter(|e| selected.contains(e.path.as_str()))
                    .count()
                    != selected.len()
                {
                    return Err(invalid.into());
                }
            }
            _ => return Err(invalid.into()),
        }

        // Process children before parents. Rebuild only their ancestors and
        // explicitly selected folders (including empty ones), in source order.
        let mut dirs: HashMap<String, Vec<Value>> = HashMap::new();
        let mut paths = Vec::new();
        let mut bytes = 0;
        for entry in self.entries.into_iter().rev() {
            let path = &entry.path;
            let included = selected.is_empty()
                || selected.contains(path.as_str())
                || path
                    .match_indices('/')
                    .any(|(i, _)| selected.contains(&path[..i]));
            let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
            let item = if let Some(file) = entry.file {
                if !included {
                    continue;
                }
                paths.push(path.clone());
                bytes += entry.size.unwrap_or(0);
                file
            } else {
                let mut children = dirs.remove(path).unwrap_or_default();
                if !included && children.is_empty() {
                    continue;
                }
                children.reverse();
                let mut folder = json!({"title":name,"type":"folder"});
                folder["children"] = Value::Array(children);
                folder
            };
            dirs.entry(parent.to_owned()).or_default().push(item);
        }
        if paths.is_empty() {
            return Err("请至少选择一个可下载文件。".into());
        }
        paths.reverse();
        let mut tree = dirs.remove("").unwrap_or_default();
        tree.reverse();
        Ok(Selection {
            title: self.title,
            tree: Value::Array(tree),
            paths,
            bytes,
        })
    }
}

#[cfg(test)]
mod tests;

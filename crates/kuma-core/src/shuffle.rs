//! Build a permutation once per shuffle. Clients keep the rich media objects,
//! while Rust groups duplicate formats within (never across) their works.
use rand::{seq::SliceRandom, Rng};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;

#[derive(Deserialize)]
struct Selection {
    current: usize,
    // None is a video. Owner numbers only have meaning in this request.
    tracks: Vec<Option<(usize, String)>>,
}

static FORMAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(wav|mp3|flac|m4a|ogg)$").unwrap());
static LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[ ._【(\[\-])(?:wav|mp3|flac|m4a|ogg)(?:版|形式)?[】)\]]?$").unwrap()
});

fn version(relative: &str) -> (String, String) {
    let path = relative.nfkc().collect::<String>().to_lowercase();
    let mut parts: Vec<_> = path.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    let file = parts.pop().unwrap_or_default();
    let suffix = FORMAT.find(file);
    let stem = suffix.map_or(file, |m| &file[..m.start()]);
    let format = suffix.map_or("", |m| &m.as_str()[1..]);
    let mut key = Vec::<String>::new();
    for dir in parts {
        let name = LABEL.replace(dir.trim(), "");
        if !name.trim().is_empty() {
            key.push(name.trim().to_owned());
        }
    }
    let stripped = LABEL.replace(stem.trim(), "");
    key.push(
        if stripped.trim().is_empty() {
            stem
        } else {
            stripped.trim()
        }
        .to_owned(),
    );
    (key.join("/"), format.to_owned())
}

impl Selection {
    fn order(&self, rng: &mut impl Rng) -> Result<Vec<usize>, String> {
        const INVALID: &str = "无法打乱当前队列。";
        if self.tracks.len() > 50_000 {
            return Err(INVALID.into());
        }
        let current = self
            .tracks
            .get(self.current)
            .and_then(Option::as_ref)
            .ok_or(INVALID)?;
        let preferred = version(&current.1).1;
        let mut chosen = HashMap::new();
        let mut audio = Vec::new();
        for (i, entry) in self.tracks.iter().enumerate() {
            if let Some((owner, path)) = entry {
                if path.len() > 32768 {
                    return Err(INVALID.into());
                }
                let (key, format) = version(path);
                let group = (*owner, key);
                if !format.is_empty() {
                    let saved = chosen
                        .entry(group.clone())
                        .or_insert_with(|| format.clone());
                    if format == preferred {
                        saved.clone_from(&format);
                    }
                }
                audio.push((i, group, format));
            }
        }
        let mut order = vec![self.current];
        for (i, group, format) in audio {
            if i != self.current && (format.is_empty() || chosen.get(&group) == Some(&format)) {
                order.push(i);
            }
        }
        order[1..].shuffle(rng);
        Ok(order)
    }
}

pub(crate) async fn shuffle(input: Value) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        let selection: Selection = serde_json::from_value(input).map_err(|_| "队列参数无效。")?;
        Ok(serde_json::json!(selection.order(&mut rand::thread_rng())?))
    })
    .await
    .map_err(|_| "无法打乱当前队列。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    async fn same_track_in_another_work_survives_and_a_video_is_excluded() {
        let order = shuffle(json!({"current":1, "tracks":[
            [0,"MP3/第一章.mp3"],[0,"ＷＡＶ/第一章.wav"],[1,"第一章.mp3"],
            [0,"B/第一章.mp3"],null,[0,"B/第一章【wav】.WAV"],[0,"无后缀"]
        ]}))
        .await
        .unwrap();
        assert_eq!(order[0], 1);
        let mut ids = order
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_u64().unwrap())
            .collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(ids, [1, 2, 5, 6]);
        assert!(shuffle(json!({"current":0,"tracks":[null]})).await.is_err());
    }
}

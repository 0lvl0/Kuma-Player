//! Only explicit labels describe an edition or supply tags. In particular,
//! a Chinese subtitle or a Japanese audio track does not identify the video.
use super::Metadata;
use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:RJ|BJ|VJ)[0-9]+").unwrap());

pub(super) fn code(text: &str) -> Option<String> {
    let mut found = None;
    for m in CODE.find_iter(&text.nfkc().collect::<String>()) {
        let id = m.as_str().to_ascii_uppercase();
        if !(8..=11).contains(&id.len()) || found.as_ref().is_some_and(|first| first != &id) {
            return None;
        }
        found = Some(id);
    }
    found
}

// Keep in sync with server/voiceComics/editions.ts. Match abbreviations only
// as separate tokens (including separators such as "_" and ".").
pub(super) fn translated(text: &str) -> bool {
    static SKIP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:日文|日语|日語|日本語|中文|汉语|漢語)(?:字幕|配音|音轨|音軌|语音|語音|音频|音頻)|(?:未|无|無|非|不)(?:汉化|漢化)").unwrap()
    });
    static MARKER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)汉化|漢化|(?:中国|中國|中文)翻[译訳譯]|(?:^|[^\pL\pN])(?:CHN|ZH|CN)(?:$|[^\pL\pN])").unwrap()
    });
    MARKER.is_match(&SKIP.replace_all(&text.nfkc().collect::<String>(), ""))
}

#[derive(Default)]
pub(super) struct Label {
    pub(super) title: String,
    pub(super) edition: bool,
    pub(super) hints: Metadata,
}

fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || "_.-–—~·".contains(c))
}

impl Label {
    pub(super) fn parse(text: &str) -> Self {
        static VERSION: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?ix)^(?:\[|【|\()?(",
                r"(?:日文|日语|日語|日本語)?原版|(?:日文|日语|日語|日本語)版?|",
                r"(?:汉化|漢化|(?:中国|中國|中文)翻[译訳譯])版?|",
                r"original|JPN?|JA|CHN|CN|ZH|1080p|720p|2160p|4k|2up|单页|双页",
                r")(?:\]|】|\))?$"
            ))
            .unwrap()
        });
        static LABEL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)[\[【(]\s*(标签|標籤|tags?|genres?|社团|社團|circle|maker)\s*[:=]\s*([^\]】)]+)[\]】)]").unwrap()
        });
        static HASH: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?:^|[\s_\[【])#([^\s_#\]】,，]+)[\]】]?").unwrap());
        static CIRCLE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[\[【]([^\]】]+)[\]】](.+)$").unwrap());
        static EMPTY: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\[\s*\]|【\s*】|\(\s*\)").unwrap());
        static EDGES: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"^(?:[\[【(][^\]】)]+[\]】)]|[^\s_.\-\[【(]+)|(?:[\[【(][^\]】)]+[\]】)]|[^\s_.\-\]】)]+)$",
            )
            .unwrap()
        });
        static SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?:(?:日文|日语|日語|日本語)?原版|(?:日文|日语|日語|日本語)版|(?:汉化|漢化)版?)$",
            )
            .unwrap()
        });

        let mut result = Self::default();
        let text = text.nfkc().collect::<String>();
        result.hints.code = code(&text);
        let text = if result.hints.code.is_some() {
            CODE.replace_all(&text, " ")
        } else {
            text.as_str().into()
        };
        let text = LABEL.replace_all(&text, |caps: &regex::Captures| {
            match caps[1].to_ascii_lowercase().as_str() {
                "社团" | "社團" | "circle" | "maker" => {
                    result.hints.circle = Some(caps[2].trim().to_owned());
                }
                _ => result.hints.add_tags(&caps[2]),
            }
            " "
        });
        let text = HASH.replace_all(&text, |caps: &regex::Captures| {
            if caps[1].chars().all(|c| c.is_ascii_digit()) {
                return caps[0].to_owned();
            }
            result.hints.add_tags(&caps[1]);
            " ".into()
        });
        let text = EMPTY.replace_all(&text, " ");
        let mut title = trim(&text);
        loop {
            if let Some(m) = EDGES
                .find_iter(title)
                .find(|m| VERSION.is_match(m.as_str()))
                .or_else(|| {
                    SUFFIX
                        .find(title)
                        .filter(|m| !title[..m.start()].ends_with(['未', '无', '無', '非', '不']))
                })
            {
                result.edition = true;
                title = trim(if m.start() == 0 {
                    &title[m.end()..]
                } else {
                    &title[..m.start()]
                });
            } else if let Some(caps) = CIRCLE
                .captures(title)
                .filter(|_| result.hints.circle.is_none())
            {
                result.hints.circle = Some(caps[1].trim().to_owned());
                title = trim(caps.get(2).unwrap().as_str());
            } else {
                break;
            }
        }
        result.title = title.split_whitespace().collect::<Vec<_>>().join(" ");
        result
    }
}

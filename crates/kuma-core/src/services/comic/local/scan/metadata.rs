use super::code;
use quick_xml::{escape::resolve_xml_entity, events::Event, Reader};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

#[derive(Default, Clone, Debug)]
pub(super) struct Metadata {
    pub(super) code: Option<String>,
    pub(super) title: Option<String>,
    pub(super) circle: Option<String>,
    pub(super) tags: Vec<String>,
    pub(super) cover: Option<String>,
}

fn scalar(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty() && text.len() <= 4096 && !text.chars().any(char::is_control)).then_some(text)
}

fn name(value: &Value) -> Option<&str> {
    value.as_str().or_else(|| value.get("name")?.as_str())
}

impl Metadata {
    pub(super) fn parse(text: &str, xml: bool) -> Self {
        let text = text.trim_start_matches('\u{feff}');
        if xml {
            return Self::comic_info(text).unwrap_or_default();
        }
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return Self::default();
        };
        // A saved DLsite product response can wrap its single work in an array.
        let item = match &value {
            Value::Array(items) if items.len() == 1 => &items[0],
            _ => &value,
        };
        let mut result = Self::json(item);
        for key in ["metadata", "metadataJson", "work", "data"] {
            if item[key].is_object() {
                result.merge(Self::json(&item[key]));
            }
        }
        result
    }

    pub(super) fn merge(&mut self, other: Self) {
        self.code = self.code.take().or(other.code);
        self.title = self.title.take().or(other.title);
        self.circle = self.circle.take().or(other.circle);
        self.cover = self.cover.take().or(other.cover);
        for tag in other.tags {
            self.add_tags(&tag);
        }
    }

    pub(super) fn add_tags(&mut self, text: &str) {
        for tag in text
            .split([',', '，', '、', ';', '；', '|', '\r', '\n'])
            .map(str::trim)
        {
            if self.tags.len() == 500 {
                break;
            }
            if !tag.is_empty()
                && tag.chars().count() <= 512
                && !tag.chars().any(char::is_control)
                && !self.tags.iter().any(|s| s.eq_ignore_ascii_case(tag))
            {
                self.tags.push(tag.to_owned());
            }
        }
    }

    fn set_title(&mut self, text: &str) {
        let candidate = code(text);
        let code_only = candidate.as_ref().is_some_and(|id| {
            text.nfkc()
                .collect::<String>()
                .trim_matches(['[', ']', '【', '】', '(', ')'])
                .trim()
                .eq_ignore_ascii_case(id)
        });
        if self.title.is_none() && !code_only {
            self.title = Some(text.to_owned());
        }
        self.code = self.code.take().or(candidate);
    }

    fn json(item: &Value) -> Self {
        let field = |key: &str| name(&item[key]).and_then(scalar);
        let mut result = Self {
            code: [
                "product_id",
                "productId",
                "workno",
                "rjCode",
                "rj_code",
                "code",
                "id",
            ]
            .into_iter()
            .find_map(|key| code(field(key)?)),
            circle: ["circle", "maker_name", "maker", "brand", "publisher"]
                .into_iter()
                .find_map(field)
                .map(str::to_owned),
            cover: ["cover", "coverPath", "cover_path"]
                .into_iter()
                .find_map(field)
                .map(str::to_owned),
            ..Self::default()
        };
        for title in ["work_name", "title", "product_name", "name"]
            .into_iter()
            .filter_map(field)
        {
            result.set_title(title);
            if result.title.is_some() {
                break;
            }
        }
        for key in ["genres", "genre", "tags"] {
            if let Some(tags) = item[key].as_array() {
                for tag in tags.iter().filter_map(name) {
                    result.add_tags(tag);
                }
            } else if let Some(tags) = name(&item[key]) {
                result.add_tags(tags);
            }
        }
        result
    }

    // Only direct children of ComicInfo describe the work. Do not resolve a
    // DTD or consume values before the whole document has parsed successfully.
    fn comic_info(text: &str) -> Option<Self> {
        let mut reader = Reader::from_str(text);
        reader.config_mut().expand_empty_elements = true;
        let mut result = Self::default();
        let mut series = None;
        let mut depth = 0usize;
        let mut seen_root = false;
        let mut value = String::new();
        loop {
            match reader.read_event().ok()? {
                Event::Start(start) => {
                    if depth == 0 {
                        if seen_root
                            || !start
                                .local_name()
                                .as_ref()
                                .eq_ignore_ascii_case("ComicInfo")
                        {
                            return None;
                        }
                        seen_root = true;
                    }
                    depth += 1;
                    if depth > 32 {
                        return None;
                    }
                }
                Event::End(end) => {
                    if depth == 2 {
                        match end.local_name().as_ref().to_ascii_lowercase().as_str() {
                            "tags" | "genre" => result.add_tags(&value),
                            "title" => {
                                if let Some(title) = scalar(&value) {
                                    result.set_title(title);
                                }
                            }
                            "series" => series = scalar(&value).map(str::to_owned),
                            "publisher" => result.circle = scalar(&value).map(str::to_owned),
                            "number" | "web" if result.code.is_none() => {
                                result.code = scalar(&value).and_then(code)
                            }
                            _ => {}
                        }
                        value.clear();
                    }
                    depth = depth.checked_sub(1)?;
                }
                Event::Text(t) if depth == 2 => value.push_str(&t),
                Event::CData(t) if depth == 2 => value.push_str(&t),
                Event::GeneralRef(r) if depth == 2 => {
                    if let Some(ch) = r.resolve_char_ref().ok()? {
                        value.push(ch);
                    } else {
                        value.push_str(resolve_xml_entity(&r)?);
                    }
                }
                Event::Text(t) if depth == 0 && !t.trim().is_empty() => return None,
                Event::CData(_) | Event::GeneralRef(_) if depth == 0 => return None,
                Event::DocType(_) => return None,
                Event::Eof => break,
                _ => {}
            }
        }
        if let Some(series) = series.filter(|_| result.title.is_none()) {
            result.set_title(&series);
        }
        (seen_root && depth == 0).then_some(result)
    }
}

#[cfg(test)]
mod tests {
    use super::Metadata;

    #[test]
    fn fills_missing_fields_without_overwriting_local_names() {
        let mut meta = Metadata::parse(
            r#"{"work_name":"【ｂｊ１２３４５６】","title":"星空","tags":"夜晚、ASMR； 夜晚","coverPath":"art.png"}"#,
            false,
        );
        meta.merge(Metadata::parse(
            "\u{feff}[{\"work_name\":\"別名\",\"maker_name\":\"星社\",\"genres\":[{\"name\":\"asmr\"},\"日常\"]}]",
            false,
        ));
        assert_eq!(meta.code.as_deref(), Some("BJ123456"));
        assert_eq!(meta.title.as_deref(), Some("星空"));
        assert_eq!(meta.circle.as_deref(), Some("星社"));
        assert_eq!(meta.cover.as_deref(), Some("art.png"));
        assert_eq!(meta.tags, ["夜晚", "ASMR", "日常"]);
    }

    #[test]
    fn xml_series_fallback_ignores_nested_titles_and_handles_references() {
        let meta = Metadata::parse(
            r#"<ComicInfo><Pages><Title>忽略</Title></Pages><Series><![CDATA[A&B]]>&#x2605;</Series>
               <Web>https://example.org/RJ123456.html</Web></ComicInfo>"#,
            true,
        );
        assert_eq!(meta.title.as_deref(), Some("A&B★"));
        assert_eq!(meta.code.as_deref(), Some("RJ123456"));
    }

    #[test]
    fn invalid_xml_never_keeps_a_partial_title() {
        for input in [
            "<ComicInfo><Title>标题</Title>",
            "<ComicInfo><Title>标题</Title><Tags>&custom;</Tags></ComicInfo>",
            "<ComicInfo><Title>标题</Title></ComicInfo><Other/>",
        ] {
            assert!(Metadata::parse(input, true).title.is_none());
        }
    }
}

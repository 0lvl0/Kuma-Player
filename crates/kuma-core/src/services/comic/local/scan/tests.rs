use super::*;
use std::fs;
use tempfile::TempDir;

fn put(root: &Path, relative: &str, content: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn library(paths: &[&str]) -> TempDir {
    let root = TempDir::new().unwrap();
    for path in paths {
        put(root.path(), path, "fixture");
    }
    root
}

fn only_work(root: &Path) -> Work {
    let mut items = scan(root).unwrap();
    assert_eq!(items.len(), 1, "{items:?}");
    items.pop().unwrap()
}

#[test]
fn merges_versions_by_code_and_keeps_nested_files_and_named_cover() {
    let root = library(&[
        "RJ01234567 海边 原版/视频/movie.mp4",
        "RJ01234567 海边 原版/00.jpg",
        "RJ01234567 海边 原版/images/Cover.PNG",
        "rj01234567 海边 汉化/movie.mp4",
        "rj01234567 海边 汉化/movie.srt",
        "RJ01234567_chn.webm",
    ]);
    let work = only_work(root.path());
    assert_eq!(work.code.as_deref(), Some("RJ01234567"));
    assert_eq!(work.title, "海边");
    assert_eq!(
        work.cover.as_deref(),
        Some("RJ01234567 海边 原版/images/Cover.PNG")
    );
    assert_eq!(work.files.len(), 6);
    let mut editions: Vec<_> = work
        .files
        .iter()
        .filter_map(|f| f.edition.as_deref())
        .collect();
    editions.sort_unstable();
    assert_eq!(editions, ["original", "translated", "translated"]);
    assert_eq!(work.key, only_work(root.path()).key);
}

#[test]
fn keeps_prefixes_lengths_and_leading_zeroes_distinct() {
    let root = library(&[
        "rj123456/movie.mp4",
        "bj123456/movie.mp4",
        "Vj123456/movie.mp4",
        "RJ1234567/movie.mp4",
        "RJ01234567/movie.mp4",
        "RJ001234567/movie.mp4",
    ]);
    let mut codes: Vec<_> = scan(root.path())
        .unwrap()
        .into_iter()
        .map(|w| w.code.unwrap())
        .collect();
    codes.sort();
    assert_eq!(
        codes,
        [
            "BJ123456",
            "RJ001234567",
            "RJ01234567",
            "RJ123456",
            "RJ1234567",
            "VJ123456"
        ]
    );
}

#[test]
fn uncoded_editions_share_a_stable_key_without_collapsing_sequels() {
    let root = library(&["星空_jp.mp4", "星空_chn.mkv", "星空 2.mp4"]);
    let mut works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 2);
    works.sort_by(|a, b| a.title.cmp(&b.title));
    assert_eq!(works[0].title, "星空");
    assert!(works[0].code.is_none());
    assert_eq!(works[0].files.len(), 2);
    assert_eq!(works[1].title, "星空 2");
    assert_ne!(works[0].key, works[1].key);
    fs::remove_file(root.path().join("星空_chn.mkv")).unwrap();
    assert!(scan(root.path())
        .unwrap()
        .iter()
        .any(|w| w.key == works[0].key));
}

#[test]
fn matches_loose_images_and_subtitles_to_the_right_video() {
    let root = library(&[
        "春.mp4",
        "春.jpg",
        "春.srt",
        "春天.webm",
        "春天.png",
        "春天.vtt",
    ]);
    let works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 2);
    for (title, image, sub) in [("春", "春.jpg", "春.srt"), ("春天", "春天.png", "春天.vtt")]
    {
        let work = works.iter().find(|w| w.title == title).unwrap();
        assert_eq!(work.cover.as_deref(), Some(image));
        assert_eq!(work.files.len(), 3);
        assert!(work
            .files
            .iter()
            .any(|f| f.kind == "image" && f.relative_path == image));
        assert!(work
            .files
            .iter()
            .any(|f| f.kind == "subtitle" && f.relative_path == sub));
    }
}

#[test]
fn selected_work_directory_supplies_its_own_title_code_and_cover() {
    let folder = "BJ123456 海风";
    let root = library(&["BJ123456 海风/movie.mp4", "BJ123456 海风/folder.jpg"]);
    let work = only_work(&root.path().join(folder));
    assert_eq!(work.title, "海风");
    assert_eq!(work.code.as_deref(), Some("BJ123456"));
    assert_eq!(work.cover.as_deref(), Some("folder.jpg"));
    assert!(work
        .files
        .iter()
        .any(|f| f.relative_path == "movie.mp4" && f.size_bytes == 7));
}

#[test]
fn local_metadata_overrides_guesses_and_accepts_common_field_names() {
    for (file, json) in [
        (
            "metadata.json",
            r#"{"product_id":"vj123456","work_name":" 海风 ","circle":{"name":"潮汐社"},"tags":[{"name":"日常"},"旅行"]}"#,
        ),
        (
            "info.json",
            r#"{"rjCode":"VJ123456","title":"海风","maker_name":"潮汐社","genres":["日常","旅行"]}"#,
        ),
        (
            "work.json",
            r#"{"code":"VJ123456","title":"海风","circle":"潮汐社","tags":["日常","旅行"]}"#,
        ),
    ] {
        let root = library(&["临时名称/movie.mp4"]);
        put(root.path(), &format!("临时名称/{file}"), json);
        let work = only_work(root.path());
        assert_eq!(work.code.as_deref(), Some("VJ123456"), "{file}");
        assert!(work.title_from_metadata);
        assert_eq!(work.title, "海风");
        assert_eq!(work.circle.as_deref(), Some("潮汐社"));
        assert!(work.tags.iter().any(|s| s == "日常"));
        assert!(work.tags.iter().any(|s| s == "旅行"));
    }
}

#[test]
fn comic_info_reads_entities_genre_and_tags_but_ignores_dtd_documents() {
    let root = library(&["松林/movie.mp4"]);
    let path = "松林/ComicInfo.xml";
    put(
        root.path(),
        path,
        r#"<?xml version="1.0"?>
        <ComicInfo>
          <Title>海风 &amp; 松林</Title>
          <Publisher>潮汐社</Publisher>
          <Genre>日常</Genre>
          <Tags>旅行, 轻松</Tags>
        </ComicInfo>"#,
    );
    let work = only_work(root.path());
    assert_eq!(work.title, "海风 & 松林");
    assert!(work.title_from_metadata);
    assert_eq!(work.circle.as_deref(), Some("潮汐社"));
    for tag in ["日常", "旅行", "轻松"] {
        assert!(work.tags.iter().any(|s| s == tag), "{tag}");
    }

    put(
        root.path(),
        path,
        r#"<!DOCTYPE ComicInfo [<!ENTITY label "旅行">]>
        <ComicInfo><Title>其他作品</Title><Tags>&label;</Tags></ComicInfo>"#,
    );
    let work = only_work(root.path());
    assert_eq!(work.title, "松林");
    assert!(!work.title_from_metadata);
    assert!(work.tags.is_empty());
}

#[test]
fn broken_metadata_falls_back_to_folder_without_importing_non_video_works() {
    let root = library(&[
        "RJ654321 松林/movie.mp4",
        "RJ654321 松林/metadata.json",
        "音频/track.flac",
        "音频/cover.jpg",
        "独立字幕.srt",
        ".cache/hidden.mp4",
    ]);
    let work = only_work(root.path());
    assert_eq!(work.title, "松林");
    assert!(!work.title_from_metadata);
    assert_eq!(work.code.as_deref(), Some("RJ654321"));
    assert!(work.cover.is_none());
    assert_eq!(work.files.len(), 1);
}

#[test]
fn language_descriptions_and_embedded_tokens_do_not_mean_translation() {
    let root = library(&[
        "RJ654321/中文字幕/movie.mp4",
        "RJ654321/未汉化/movie.mp4",
        "RJ654321/CHNvoice/movie.mp4",
        "RJ654321/汉化/日文字幕/movie.mp4",
    ]);
    let work = only_work(root.path());
    assert_eq!(work.files.len(), 4);
    for file in work.files {
        let translated = file.relative_path.contains("/汉化/");
        assert_eq!(
            file.edition.as_deref(),
            Some(if translated { "translated" } else { "original" }),
            "{}",
            file.relative_path
        );
    }
}

#[cfg(unix)]
#[test]
fn rejects_linked_roots_and_skips_linked_media_directories_and_metadata() {
    use std::os::unix::fs::symlink;

    let root = library(&["松林/movie.mp4"]);
    let outside = library(&["external.mp4", "cover.jpg"]);
    put(outside.path(), "metadata.json", r#"{"title":"外部作品"}"#);
    let link = root.path().join("链接");
    symlink(outside.path(), &link).unwrap();
    assert!(scan(&link).is_err());
    for name in ["external.mp4", "cover.jpg", "metadata.json"] {
        symlink(
            outside.path().join(name),
            root.path().join("松林").join(name),
        )
        .unwrap();
    }
    let work = only_work(root.path());
    assert_eq!(work.title, "松林");
    assert_eq!(work.files.len(), 1);
    assert!(work.cover.is_none());
}

#[test]
fn explicit_labels_supply_tags_and_circle_but_not_version_labels() {
    let root = library(&[
        "【潮汐社】潮声【汉化版】[标签：旅行、日常] #海边/movie.mp4",
        "【潮汐社】潮声_jp_1080p/movie.mp4",
        "【山林社】潮声_jp/movie.mp4",
    ]);
    let works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 2, "{works:?}");
    let work = works
        .iter()
        .find(|w| w.circle.as_deref() == Some("潮汐社"))
        .unwrap();
    assert_eq!(work.title, "潮声");
    assert_eq!(work.tags, ["旅行", "日常", "海边"]);
    assert_eq!(work.files.len(), 2);
}

#[test]
fn loose_versions_share_artwork_and_work_metadata() {
    let root = library(&["松林_chn.mp4", "松林_jp.mp4", "cover.jpg", "树.jpg"]);
    put(
        root.path(),
        "info.json",
        r#"{"title":"松林的风","tags":["日常"],"cover":"树.jpg"}"#,
    );
    let work = only_work(root.path());
    assert!(work.title_from_metadata);
    assert_eq!(work.title, "松林的风");
    assert_eq!(work.cover.as_deref(), Some("树.jpg"));
    assert_eq!(work.tags, ["日常"]);
}

#[test]
fn selecting_a_single_plain_folder_uses_its_name_for_generic_videos() {
    let root = library(&[
        "松林/原版/movie.mp4",
        "松林/汉化版/movie.mp4",
        "松林/cover.webp",
    ]);
    let work = only_work(&root.path().join("松林"));
    assert_eq!(work.title, "松林");
    assert_eq!(work.cover.as_deref(), Some("cover.webp"));
    assert_eq!(work.files.len(), 3);
}

#[test]
fn numbered_videos_in_a_collection_never_merge_across_different_codes() {
    let root = library(&[
        "合集/RJ123456 松林_jp.mp4",
        "合集/RJ123456 松林_chn.mp4",
        "合集/VJ00234567 山谷.webm",
        "合集/VJ00234567 山谷.png",
    ]);
    let works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 2, "{works:?}");
    assert_eq!(works[0].title, "松林");
    assert_eq!(works[1].title, "山谷");
    assert_eq!(works[1].cover.as_deref(), Some("合集/VJ00234567 山谷.png"));
}

#[test]
fn ignores_oversize_and_nonmatching_sidecar_claims() {
    let root = library(&[
        "一/RJ123456/movie.mp4",
        "一/RJ123456/folder.jpg",
        "二/cover.jpg",
    ]);
    put(
        root.path(),
        "一/RJ123456/work.json",
        r#"{"cover":"../../二/cover.jpg","code":"RJ999999","title":"其他"}"#,
    );
    put(
        root.path(),
        "一/RJ123456/metadata.json",
        &format!(
            "{{\"title\":\"错误\"}}{}",
            " ".repeat(MAX_METADATA as usize)
        ),
    );
    let work = only_work(root.path());
    assert_eq!(work.title, "RJ123456");
    assert!(!work.title_from_metadata);
    assert_eq!(work.cover.as_deref(), Some("一/RJ123456/folder.jpg"));
}

#[test]
fn meaningful_video_title_fills_an_id_only_directory_and_supplies_explicit_tags() {
    let root = library(&[
        "RJ123456/[潮汐社] 夏天的海风_chn [Tags=夏天、海边].mp4",
        "RJ123456/movie_jp.mp4",
    ]);
    let work = only_work(root.path());
    assert_eq!(work.title, "夏天的海风");
    assert_eq!(work.tags, ["夏天", "海边"]);
    assert_eq!(work.circle.as_deref(), Some("潮汐社"));
    assert!(!work.title_from_metadata);
}

#[test]
fn ambiguous_numbers_and_same_plain_stems_do_not_collapse() {
    let root = library(&[
        "RJ12345.mp4",
        "RJ1234567890.mp4",
        "BJ123456 RJ234567.webm",
        "同名.mp4",
        "同名.mkv",
        "同名/video.mp4",
    ]);
    let works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 6);
    assert!(works.iter().all(|w| w.code.is_none()));
    assert_eq!(
        works.iter().map(|w| &w.key).collect::<HashSet<_>>().len(),
        6
    );
}

#[test]
fn manual_title_or_circle_edits_keep_the_same_uncoded_identity() {
    let root = library(&["海边/原版.mp4", "海边/汉化.mp4"]);
    let before = only_work(root.path());
    put(
        root.path(),
        "海边/metadata.json",
        r#"{"title":"新的名字","circle":"潮汐社"}"#,
    );
    let after = only_work(root.path());
    assert_eq!(after.title, "新的名字");
    assert_eq!(after.key, before.key);
}

#[test]
fn explicit_versions_can_use_their_base_name_as_loose_cover() {
    let root = library(&["海边_jp.mp4", "海边_chn.webm", "海边.png"]);
    let work = only_work(root.path());
    assert_eq!(work.cover.as_deref(), Some("海边.png"));
    assert_eq!(work.files.len(), 3);
}

#[test]
fn adjoining_chinese_edition_markers_do_not_swallow_negations_or_sequels() {
    let root = library(&[
        "海边日文原版.mp4",
        "海边汉化版.mp4",
        "海边未汉化.mp4",
        "海边2原版.mp4",
    ]);
    let works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 3, "{works:?}");
    assert_eq!(
        works
            .iter()
            .find(|w| w.title == "海边")
            .unwrap()
            .files
            .len(),
        2
    );
    let negative = works.iter().find(|w| w.title == "海边未汉化").unwrap();
    assert_eq!(negative.files[0].edition.as_deref(), Some("original"));
}

#[test]
fn numbered_work_keys_remain_the_same_across_selected_roots() {
    let a = library(&["RJ00123456 海边/movie.mp4"]);
    let b = library(&["rj00123456 海边 汉化/视频.mp4"]);
    let original = only_work(a.path());
    let translated = only_work(b.path());
    assert_eq!(original.key, translated.key);
    assert_eq!(original.title, translated.title);
    assert_eq!(original.files[0].edition.as_deref(), Some("original"));
    assert_eq!(translated.files[0].edition.as_deref(), Some("translated"));
}

#[test]
fn distinct_codes_in_a_numbered_folder_are_not_conflated() {
    let root = library(&["RJ00123456/movie.mp4", "RJ00123456/BJ123456 另一部作品.mp4"]);
    let works = scan(root.path()).unwrap();
    assert_eq!(works.len(), 2);
    assert_eq!(works[0].code.as_deref(), Some("BJ123456"));
    assert_eq!(works[1].code.as_deref(), Some("RJ00123456"));
}

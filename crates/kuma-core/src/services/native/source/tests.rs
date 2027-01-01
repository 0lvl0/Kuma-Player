use super::*;

const CDN: &str = "https://raw.kiko-play-niptan.one/123456/1?sig=private";

fn source() -> Value {
    json!({"workId":"RJ123456","sourceUrl":"https://api.asmr-200.com"})
}

fn metadata() -> Value {
    json!({"id":123456,"source_id":"RJ123456","title":"Example","original_workno":"RJ654321"})
}

fn file(name: &str) -> Value {
    json!({
        "type":"audio", "title":name, "mediaDownloadUrl":CDN, "size":8,
        "hash":"123456/1","sha256":"a".repeat(64),
        "work_id":123456, "work":metadata(), "privateNote":"not-for-server"
    })
}

fn tracks() -> Value {
    json!([
        {"type":"folder","title":"音轨","children":[
            file("01.wav"),
            {"type":"text","title":"01.lrc","mediaDownloadUrl":"https://api.asmr-200.com/api/media/download/123456/2"},
            {"type":"folder","title":"空","children":[]}
        ]},
        {"type":"folder","title":"音轨二","children":[
            {"type":"audio","title":"02.wav","size":17,"mediaDownloadUrl":"https://fast.kiko-play-niptan.one/123456/3"}
        ]}
    ])
}

fn manifest() -> Manifest {
    build(&source(), &metadata(), &tracks()).unwrap()
}

#[test]
fn public_preview_and_server_tree_do_not_forward_private_metadata() {
    let preview = manifest().preview();
    assert_eq!(preview["workId"], source()["workId"]);
    assert_eq!(preview["sourceUrl"], source()["sourceUrl"]);
    assert_eq!(preview["totalFiles"], 3);
    assert_eq!(preview["totalBytes"], 25);
    assert_eq!(preview["unknownSizeFiles"], 1);
    let entries = preview["entries"].as_array().unwrap();
    assert!(entries.contains(&json!({"type":"file","path":"音轨/01.lrc","size":null})));
    assert!(entries.contains(&json!({"type":"directory","path":"音轨/空","size":null})));
    for private in [
        "mediaDownloadUrl",
        "sig=private",
        "sha256",
        "not-for-server",
    ] {
        assert!(!preview.to_string().contains(private));
    }
    let selected = manifest()
        .select(&json!({"manifestId":preview["manifestId"], "selectedPaths":["音轨/01.wav"]}))
        .unwrap();
    assert_eq!(selected.title, "Example");
    assert_eq!(selected.paths, ["音轨/01.wav"]);
    assert_eq!(selected.bytes, 8);
    assert_eq!(
        selected.tree,
        json!([{"type":"folder","title":"音轨","children":[
            {"type":"audio","title":"01.wav","mediaDownloadUrl":CDN}
        ]}])
    );
}

#[test]
fn folder_selection_keeps_empty_directories_and_respects_path_boundaries() {
    let id = manifest().preview()["manifestId"].clone();
    let selected = manifest()
        .select(&json!({
            "manifestId":id,"selectedPaths":["音轨","音轨/01.wav"]
        }))
        .unwrap();
    assert_eq!(selected.paths, ["音轨/01.wav", "音轨/01.lrc"]);
    assert_eq!(selected.tree.as_array().unwrap().len(), 1);
    assert_eq!(selected.tree[0]["children"][2], tracks()[0]["children"][2]);
    assert_eq!(selected.bytes, 8);

    let all = manifest().select(&json!({})).unwrap();
    assert_eq!(all.paths.len(), 3);
    assert_eq!(all.bytes, 25);
    for paths in [
        json!([]),
        json!(["音轨/空"]),
        json!(["音轨/01.wav", "音轨/01.wav"]),
        json!(["音轨/../01.wav"]),
        json!(["音轨/缺失.wav"]),
        json!([1]),
        json!(null),
    ] {
        assert!(manifest()
            .select(&json!({"manifestId":id,"selectedPaths":paths}))
            .is_err());
    }
    assert!(manifest().select(&json!({"manifestId":id})).is_err());
    assert!(manifest()
        .select(&json!({"selectedPaths":["音轨"]}))
        .is_err());
}

#[test]
fn refreshed_links_are_used_but_a_changed_manifest_requires_a_new_preview() {
    let id = manifest().preview()["manifestId"].clone();
    let input = json!({"manifestId":id,"selectedPaths":["音轨/01.wav"]});
    let mut fresh = tracks();
    let renewed = CDN.replace("private", "refreshed");
    fresh[0]["children"][0]["mediaDownloadUrl"] = json!(renewed);
    fresh.as_array_mut().unwrap().reverse();
    let selected = build(&source(), &metadata(), &fresh)
        .unwrap()
        .select(&input)
        .unwrap();
    assert_eq!(selected.tree[0]["children"][0]["mediaDownloadUrl"], renewed);
    for (key, value) in [
        ("size", json!(9)),
        ("hash", json!("123456/99")),
        ("sha256", json!("b".repeat(64))),
        ("title", json!("03.wav")),
    ] {
        let mut changed = tracks();
        changed[0]["children"][0][key] = value;
        assert!(build(&source(), &metadata(), &changed)
            .unwrap()
            .select(&input)
            .is_err());
    }
    let mut mirror = source();
    mirror["sourceUrl"] = json!("https://api.asmr.one");
    assert!(build(&mirror, &metadata(), &tracks())
        .unwrap()
        .select(&input)
        .is_err());
}

#[test]
fn mismatched_work_or_track_ownership_fails_closed() {
    for (key, value) in [
        ("id", json!(654321)),
        ("source_id", json!("RJ654321")),
        ("source_id", json!(null)),
    ] {
        let mut bad = metadata();
        bad[key] = value;
        assert!(build(&source(), &bad, &tracks()).is_err());
    }
    for (key, value) in [
        ("work_id", json!(654321)),
        ("work_id", json!(false)),
        ("work", json!({"id":654321})),
        ("work", json!({"work_id":"654321"})),
        ("work", json!({"source_id":"RJ654321"})),
        ("work", json!([])),
    ] {
        let mut bad = tracks();
        bad[0]["children"][0][key] = value;
        assert!(build(&source(), &metadata(), &bad).is_err());
    }
}

#[test]
fn rejects_invalid_names_collisions_and_malformed_trees() {
    for name in [
        "",
        ".",
        "..",
        "a/b",
        r"a\b",
        "a\u{0}b",
        "a:b",
        "NUL.txt",
        "tail.",
        "song?",
        "track#1.wav",
        &"音".repeat(81),
    ] {
        assert!(
            build(&source(), &metadata(), &json!([file(name)])).is_err(),
            "{name:?}"
        );
    }
    for nodes in [
        json!([file("A.wav"), file("a.WAV")]),
        json!([file("é.wav"), file("e\u{301}.wav")]),
        json!([{"type":"folder","title":"temp_downloading_kikoeru","children":[file("f.wav")]}]),
        json!([{"type":"folder","title":"missing"},file("f.wav")]),
        json!([]),
    ] {
        assert!(build(&source(), &metadata(), &nodes).is_err());
    }
    let mut deep = json!([file("f.wav")]);
    for _ in 0..34 {
        deep = json!([{"type":"folder","title":"f","children":deep}]);
    }
    assert!(build(&source(), &metadata(), &deep).is_err());
}

#[test]
fn rejects_invalid_sizes_checksums_and_untrusted_download_addresses() {
    for (key, invalid) in [
        ("size", json!(-1)),
        ("size", json!(true)),
        ("size", json!(1_u64 << 53)),
        ("sha256", json!("a".repeat(63))),
        ("sha256", json!("g".repeat(64))),
    ] {
        let mut bad = file("01.wav");
        bad[key] = invalid;
        assert!(build(&source(), &metadata(), &json!([bad])).is_err());
    }
    for url in [
        "http://raw.kiko-play-niptan.one/a",
        "https://raw.kiko-play-niptan.one.invalid/a",
        "https://private@raw.kiko-play-niptan.one/a",
        "https://127.0.0.1/a",
        "https://api.asmr.one:8080/file",
        "https://api.asmr.one/file#private",
        "https://raw.kiko-play-niptan.one/a?auth_token=private",
        "https://raw.kiko-play-niptan.one/a?Access%5FToken=private",
    ] {
        let mut bad = file("01.wav");
        bad["mediaDownloadUrl"] = json!(url);
        let Err(error) = build(&source(), &metadata(), &json!([bad])) else {
            panic!("unexpectedly accepted {url}")
        };
        assert!(!error.contains("private"));
    }
}

#[test]
fn bounds_expansion_before_creating_the_public_preview() {
    let mut folder = json!({"type":"folder","title":"root"});
    folder["children"] = Value::Array(vec![Value::Null; MAX_ENTRIES]);
    let tracks = Value::Array(vec![folder]);
    assert_eq!(
        build(&source(), &metadata(), &tracks).err().as_deref(),
        Some(LIMIT)
    );

    let mut first = file("track1.wav");
    first["size"] = json!(MAX_SAFE_INTEGER);
    assert!(build(&source(), &metadata(), &json!([first, file("track2.wav")])).is_err());
}

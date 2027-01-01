use super::*;
use std::{fs, sync::Arc};
use tempfile::TempDir;

async fn open(dir: &TempDir) -> Arc<Core> {
    let core = Core::with_key_source(dir.path().join("data"), || {
        panic!("a local-only library must not require an account")
    })
    .unwrap();
    core.start_media().await.unwrap();
    core
}

async fn call(core: &Arc<Core>, channel: &str, payload: Value) -> Value {
    core.dispatch(channel, payload)
        .await
        .unwrap_or_else(|e| panic!("{channel}: {e}"))
}

async fn import(core: &Arc<Core>, dir: &TempDir) -> (Value, Value) {
    let folder = dir.path().join("comics");
    let work = folder.join("RJ01234567 月光");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("原版.mp4"), b"original").unwrap();
    fs::write(work.join("汉化.mp4"), b"translated").unwrap();
    let roots = crate::services::add_local_comic_folder(core, folder)
        .await
        .unwrap();
    core.set_setting("voiceComic.enabled", &json!(true))
        .unwrap();
    let works = call(core, "voiceComic:localList", Value::Null).await;
    assert_eq!(works.as_array().unwrap().len(), 1);
    assert_eq!(works[0]["videoCount"], 2);
    (roots["roots"][0]["id"].clone(), works[0].clone())
}

fn video<'a>(work: &'a Value, name: &str) -> &'a Value {
    work["mediaFiles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| {
            file["type"] == "video" && file["relativePath"].as_str().unwrap().ends_with(name)
        })
        .unwrap()
}

#[tokio::test]
async fn local_edition_choice_and_positions_survive_restart_and_rescan() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir).await;
    let (root, work) = import(&core, &dir).await;
    let original = video(&work, "原版.mp4");
    let selected = video(&work, "汉化.mp4");
    let remember = json!({"workId":work["id"], "mediaId":selected["id"]});
    call(&core, "voiceComic:rememberWork", remember.clone()).await;
    // A late pause on the other edition must not override the selection.
    for (file, pos) in [(selected, 35_000), (original, 80_000)] {
        assert_eq!(file["id"], file["path"]);
        let save = json!({"filePath":file["path"], "positionMs":pos, "durationMs":100_000});
        assert_eq!(call(&core, "playback:saveState", save).await["ok"], true);
    }
    let snapshot: String = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT snapshot_json FROM voice_comic_history WHERE source_id='local'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(snapshot, "{}");
    drop(core);

    let core = open(&dir).await;
    let recent = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(recent.as_array().unwrap().len(), 1);
    assert_eq!(
        recent[0]["metadataJson"]["voiceComicLastPlayedMediaId"],
        selected["id"]
    );
    assert_eq!(
        recent[0]["metadataJson"]["voiceComicLastPositionMs"],
        35_000
    );
    assert_eq!(recent[0]["progress"], 0.35);
    assert_ne!(video(&recent[0], "汉化.mp4")["url"], selected["url"]);
    let saved = call(&core, "playback:getState", original["path"].clone()).await;
    assert_eq!(saved["positionMs"], 80_000);
    let list = call(&core, "voiceComic:localList", Value::Null).await;
    assert_eq!(list[0]["progress"], recent[0]["progress"]);

    fs::remove_file(dir.path().join("comics/RJ01234567 月光/汉化.mp4")).unwrap();
    call(&core, "voiceComic:localRescan", json!({"rootId":root})).await;
    assert!(core
        .dispatch("voiceComic:rememberWork", remember)
        .await
        .is_err());
    let fallback = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(
        fallback[0]["metadataJson"]["voiceComicLastPlayedMediaId"],
        original["id"]
    );
    assert_eq!(fallback[0]["progress"], 0.8);
    call(&core, "voiceComic:localRemove", json!({"rootId":root})).await;
    assert_eq!(
        call(&core, "voiceComic:recentWorks", Value::Null).await,
        json!([])
    );
    let stale = json!({"workId":work["id"], "mediaId":original["id"]});
    assert!(core
        .dispatch("voiceComic:rememberWork", stale)
        .await
        .is_err());
}

#[tokio::test]
async fn unplayed_local_favorites_and_lists_survive_restart_without_faking_history() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir).await;
    let (_, work) = import(&core, &dir).await;
    let id = &work["id"];
    call(&core, "favorite:set", json!({"id":id, "liked":true})).await;
    let add = json!({"workId":id, "newName":"稍后观看"});
    assert_eq!(call(&core, "collection:addWork", add).await["added"], true);
    drop(core);

    let core = open(&dir).await;
    assert_eq!(
        call(&core, "favorite:list", Value::Null).await,
        json!([{"id":id, "remote":null}])
    );
    let lists = call(&core, "collection:list", Value::Null).await;
    assert_eq!(lists[0]["workIds"], json!([id]));
    let select = json!({"mode":"selection", "ids":lists[0]["workIds"]});
    let selected = call(&core, "voiceComic:localList", select).await;
    assert_eq!(selected[0]["id"], *id);
    assert_eq!(selected[0]["videoCount"], 2);
    assert!(selected[0]["lastPlayedAt"].is_null());
    assert_eq!(
        call(&core, "voiceComic:recentWorks", Value::Null).await,
        json!([])
    );
}

#[tokio::test]
async fn local_and_nas_editions_with_the_same_code_keep_separate_history() {
    use crate::services::{Profiles, Service};
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().join("data")).unwrap();
    let (_, work) = import(&core, &dir).await;
    let selected = video(&work, "汉化.mp4");
    // Seed an offline profile without relying on a network service.
    let mut profiles = Profiles::default();
    profiles
        .select(
            Service::Comic,
            &json!({
                "serviceUrl":"https://example.invalid", "token":"a".repeat(32)
            }),
        )
        .unwrap();
    profiles.save(Service::Comic, &core).unwrap();
    let source = &profiles.current().unwrap().id;
    let work_id = format!("voice-comic:{source}:work:voice-comic:RJ01234567");
    let media_id = format!(
        "voice-comic:{source}:media:voice-comic-file-{}",
        "b".repeat(64)
    );
    let snapshot = json!({
        "id":work_id, "rjCode":"RJ01234567", "metadataJson":{},
        "mediaFiles":[{"id":media_id, "path":media_id, "type":"video",
                       "url":format!("/api/media/voice-comic-file-{}", "b".repeat(64))}]
    });
    record(
        &core.db.lock().unwrap(),
        source,
        &work_id,
        &media_id,
        &snapshot.to_string(),
    )
    .unwrap();
    let mixed = json!({"workId":work["id"], "mediaId":media_id});
    assert!(core
        .dispatch("voiceComic:rememberWork", mixed)
        .await
        .is_err());
    let play = json!({"workId":work["id"], "mediaId":selected["id"]});
    call(&core, "voiceComic:rememberWork", play.clone()).await;
    let recent = call(&core, "voiceComic:recentWorks", Value::Null).await;
    let rows = recent.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(
        |w| w["id"] == work_id && w["metadataJson"]["voiceComicLastPlayedMediaId"] == media_id
    ));
    assert!(rows.iter().any(|w| w["id"] == work["id"]
        && w["metadataJson"]["voiceComicLastPlayedMediaId"] == selected["id"]));
    // An unreadable saved profile must not hide the local copy.
    core.set_secret(Service::Comic.key(), "invalid profile")
        .unwrap();
    let offline = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(offline.as_array().unwrap().len(), 1);
    assert_eq!(offline[0]["id"], work["id"]);
    core.set_setting("voiceComic.enabled", &json!(false))
        .unwrap();
    assert!(core
        .dispatch("voiceComic:rememberWork", play)
        .await
        .is_err());
}

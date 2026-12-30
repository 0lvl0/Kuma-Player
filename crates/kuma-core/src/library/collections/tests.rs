use super::*;

const BASE: &str = "https://catalog.example.test";
const WORK: &str = "kikoeru:root-1:local_42";

fn remote() -> Value {
    json!({
        "id":WORK,"sourceType":"kikoeru","workKind":"folder","language":"ja",
        "rootPaths":[BASE],"externalId":"local_42","title":"在线作品","creator":"社团",
        "audioCount":1,"imageCount":0,"videoCount":0,"hasSubtitles":true,
        "mediaFiles":[],"subtitleFiles":[],"progress":0,"coverPath":null,
        "metadataJson":{"provider":"kikoeru","kikoeruWorkId":"local_42","circle":"社团",
            "voiceActors":["演员"],"genres":["日常"],"durationMs":12000,"release":"2026-01-01",
            "token":"discard-this-secret","memo":{"url":"https://private.example/track"}}
    })
}

fn open(dir: &tempfile::TempDir) -> Arc<Core> {
    Core::with_key_source(dir.path().to_owned(), || Ok([73; 32])).unwrap()
}

fn source(core: &Core) {
    upsert_remote(&core.db.lock().unwrap(), BASE, "私服", false).unwrap();
}

async fn call(core: &Arc<Core>, action: &str, payload: Value) -> Value {
    core.dispatch(action, payload).await.unwrap()
}

#[tokio::test]
async fn create_and_add_is_atomic_and_legacy_add_remains_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let add = |args| core.dispatch("collection:addWork", args);
    for bad in [
        json!({"workId":"local:1","newName":"  \t "}),
        json!({"workId":" ","newName":"无效"}),
        json!({"workId":"local:1","newName":"冲突","collectionId":1}),
        json!({"workId":"local:1"}),
    ] {
        assert!(add(bad).await.is_err());
    }
    source(&core);
    core.db.lock().unwrap().execute_batch(
        "CREATE TRIGGER fail_item BEFORE INSERT ON collection_items BEGIN SELECT RAISE(ABORT,'rollback'); END;"
    ).unwrap();
    assert!(
        add(json!({"workId":WORK,"newName":"必须回滚","remote":remote()}))
            .await
            .is_err()
    );
    assert_eq!(call(&core, "collection:list", Value::Null).await, json!([]));
    assert_eq!(
        call(&core, "library:listWorks", Value::Null).await,
        json!([])
    );
    core.db
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_item")
        .unwrap();
    let result = add(json!({"workId":"local:1","newName":"  通勤  "}))
        .await
        .unwrap();
    assert_eq!(result, json!({"ok":true,"added":true,"collectionId":1}));
    assert_eq!(
        add(json!({"workId":"local:1","collectionId":1}))
            .await
            .unwrap(),
        json!({"ok":true,"added":false,"collectionId":1})
    );
    assert_eq!(
        call(&core, "collection:list", Value::Null).await,
        json!([{"id":1,"name":"通勤","workIds":["local:1"]}])
    );
}

#[tokio::test]
async fn unplayed_remote_survives_restart_without_becoming_recent_and_is_pruned_at_last_removal() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    source(&core);
    let add = json!({"workId":WORK,"newName":"通勤","remote":remote()});
    assert_eq!(
        call(&core, "collection:addWork", add.clone()).await["added"],
        true
    );
    drop(core);
    let core = open(&dir);
    let list = || call(&core, "library:listWorks", Value::Null);
    let works = list().await;
    assert_eq!(works.as_array().unwrap().len(), 1);
    let work = &works[0];
    assert_eq!(work["id"], WORK);
    assert_eq!(work["rootPaths"], json!([BASE]));
    assert_eq!(work["title"], "在线作品");
    assert_eq!(work["metadataJson"]["voiceActors"], json!(["演员"]));
    assert_eq!(work["metadataJson"]["kikoeruWorkId"], "local_42");
    assert!(!work.to_string().contains("discard-this-secret"));
    assert!(!work.to_string().contains("private.example"));
    assert!(work["lastPlayedAt"].is_null());
    assert_eq!(work["progress"].as_f64(), Some(0.));
    assert!(work["lastPlayedRelativePath"].is_null());
    assert_eq!(
        call(&core, "library:workFiles", json!(WORK)).await["mediaFiles"],
        json!([])
    );
    assert_eq!(
        call(&core, "collection:list", Value::Null).await[0]["workIds"],
        json!([WORK])
    );
    let duplicate = call(
        &core,
        "collection:addWork",
        json!({"collectionId":1,"workId":WORK,"remote":remote()}),
    )
    .await;
    assert_eq!(duplicate["added"], false);
    call(
        &core,
        "collection:addWork",
        json!({"workId":WORK,"newName":"晚间"}),
    )
    .await;
    call(&core, "collection:delete", json!({"collectionId":1})).await;
    assert_eq!(list().await, works);
    call(
        &core,
        "collection:removeWork",
        json!({"collectionId":2,"workId":WORK}),
    )
    .await;
    assert_eq!(list().await, json!([]));
    let again = call(&core, "collection:addWork", add).await;
    call(
        &core,
        "collection:delete",
        json!({"collectionId":again["collectionId"]}),
    )
    .await;
    assert_eq!(list().await, json!([]));
}

#[tokio::test]
async fn collection_snapshot_rejects_unrelated_roots_ids_and_urls() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    source(&core);
    let add = |work| {
        core.dispatch(
            "collection:addWork",
            json!({"workId":WORK,"newName":"新建","remote":work}),
        )
    };
    for (key, value) in [
        ("rootPaths", json!(["https://other.example"])),
        ("id", json!("kikoeru:root-2:local_42")),
        ("sourceType", json!("local")),
        ("coverPath", json!("https://other.example/cover")),
        ("coverPath", json!(format!("{BASE}/api/cover/unauthorized"))),
    ] {
        let mut bad = remote();
        bad[key] = value;
        assert!(add(bad).await.is_err(), "{key}");
    }
    let mut wrong = remote();
    wrong["metadataJson"]["kikoeruWorkId"] = json!("another");
    assert!(add(wrong).await.is_err());
    upsert_remote(
        &core.db.lock().unwrap(),
        "https://other.example",
        "另一台私服",
        false,
    )
    .unwrap();
    assert!(add(remote()).await.is_err());
    assert_eq!(call(&core, "collection:list", Value::Null).await, json!([]));
}

#[tokio::test]
async fn asmr_card_keeps_its_granted_cover_and_upgrades_on_first_playback() {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let base = "https://api.asmr.one";
    let id = "kikoeru:root-1:42";
    let path = "/api/cover/42.jpg?type=main";
    let cover = format!("{base}{path}");
    // Seed an anonymous account's cover grant locally. No calls to the mirror.
    {
        let db = core.db.lock().unwrap();
        upsert_remote(&db, base, "ASMR.one", true).unwrap();
        let scope = Sha256::new()
            .chain_update(1_u64.to_be_bytes())
            .chain_update(b"asmr.one\0")
            .finalize();
        db.execute(
            "INSERT INTO kikoeru_resources VALUES (?,?,?)",
            params![
                format!("kikoeru:{}", hex::encode(scope)),
                &Sha256::digest(path)[..],
                id
            ],
        )
        .unwrap();
    }
    let mut work = remote();
    work["id"] = json!(id);
    work["metadataJson"]["kikoeruWorkId"] = json!(42);
    work["externalId"] = json!("RJ000042");
    work["rootPaths"] = json!([base]);
    work["coverPath"] = json!(cover);
    call(
        &core,
        "collection:addWork",
        json!({"workId":id,"newName":"收藏","remote":work}),
    )
    .await;
    let saved = files::list(&core, &core.db.lock().unwrap()).unwrap();
    assert_eq!(saved[0]["coverPath"], cover);
    assert_eq!(saved[0]["metadataJson"]["kikoeruWorkId"], "42");
    let mut playing = saved[0].clone();
    let url = format!("{base}/api/media/42");
    playing["mediaFiles"] = json!([{"type":"audio","path":url,"url":url,"relativePath":"01.wav"}]);
    call(
        &core,
        "playback:rememberWork",
        json!({"rootId":1,"work":playing}),
    )
    .await;
    call(&core, "collection:delete", json!({"collectionId":1})).await;
    let works = call(&core, "library:listWorks", Value::Null).await;
    assert_eq!(works.as_array().unwrap().len(), 1);
    assert!(works[0]["lastPlayedAt"].is_string());
    assert_eq!(
        call(&core, "library:workFiles", json!(id)).await["mediaFiles"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn adding_an_offline_work_never_overwrites_real_playback_or_files() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    source(&core);
    let mut playing = remote();
    playing["title"] = json!("原作品");
    let url = format!("{BASE}/api/media/test");
    playing["mediaFiles"] =
        json!([{"type":"audio","path":url,"url":url,"relativePath":"01.wav","durationMs":12000}]);
    call(
        &core,
        "playback:rememberWork",
        json!({"rootId":1,"work":playing}),
    )
    .await;
    call(
        &core,
        "playback:saveState",
        json!({"filePath":url,"positionMs":6000,"durationMs":12000}),
    )
    .await;
    mark_remote(&core.db.lock().unwrap(), 1, Some("离线")).unwrap();
    let list = || call(&core, "library:listWorks", Value::Null);
    let files = || call(&core, "library:workFiles", json!(WORK));
    let before = list().await;
    let tracks = files().await;
    assert_eq!(before[0]["progress"], 0.5);
    assert!(before[0]["lastPlayedAt"].is_string());
    assert_eq!(tracks["mediaFiles"].as_array().unwrap().len(), 1);
    call(
        &core,
        "collection:addWork",
        json!({"newName":"离线","workId":WORK,"remote":remote()}),
    )
    .await;
    assert_eq!(list().await, before);
    assert_eq!(files().await, tracks);
    call(&core, "collection:delete", json!({"collectionId":1})).await;
    assert_eq!(list().await, before);
    assert_eq!(files().await, tracks);
}

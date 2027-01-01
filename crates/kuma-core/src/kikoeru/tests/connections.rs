use super::*;

const REMOVE: &str = "kikoeru:removeConnection";

async fn roots(core: &Arc<Core>) -> Value {
    core.dispatch("library:listRoots", json!({"checkReachability":false}))
        .await
        .unwrap()
}

#[tokio::test]
async fn removing_a_login_revokes_access_but_preserves_history_for_an_explicit_reconnect() {
    let site = nas_site("fixture").await;
    let dir = tempdir().unwrap();
    let open = || Core::with_key_source(dir.path().into(), || Ok([16; 32])).unwrap();
    let core = open();
    let login =
        |username: &str| json!({"serverUrl":site.base,"username":username,"password":"test"});
    let result = core.dispatch("kikoeru:connect", login("A")).await.unwrap();
    let id = result["root"]["id"].as_u64().unwrap();
    let root = Root::from_db(&database(&core).unwrap(), id).unwrap();
    let stable = root.work_key("42");
    let cover = format!("{}/api/cover/42", site.base);
    catalog::page(&core, &root, json!({"works":[{"id":42}]}), 1, 50).unwrap();
    assert!(authorize(&core, &cover, Some(&stable)).await.is_ok());
    let audio = format!("{}/api/media/42", site.base);
    let remember = |root: u64| {
        json!({"rootId":root,"work":{
            "id":format!("kikoeru:root-{root}:42"),"sourceType":"kikoeru","language":"ja","workKind":"folder",
            "progress":0,"metadataJson":{"provider":"kikoeru"},"subtitleFiles":[],
            "mediaFiles":[{"type":"audio","path":audio,"url":audio,"relativePath":"a.mp3"}]
        }})
    };
    core.dispatch("playback:rememberWork", remember(id))
        .await
        .unwrap();
    core.dispatch(
        "playback:saveState",
        json!({"workId":stable,"relativePath":"a.mp3",
        "filePath":audio,"positionMs":3000,"durationMs":10000}),
    )
    .await
    .unwrap();
    let snapshot = json!({"id":stable,"rootPaths":[site.base],"coverPath":cover});
    core.dispatch(
        "favorite:set",
        json!({"id":stable,"liked":true,"remote":snapshot}),
    )
    .await
    .unwrap();
    let works = json!({"queueWorkIds":[stable]});
    let before = core
        .dispatch("library:listWorks", works.clone())
        .await
        .unwrap();
    assert_eq!(before[0]["progress"], 0.3);
    let calls = site.calls().len();
    let remove = json!({"serverUrl":format!("{}/works/",site.base)});
    assert_eq!(
        core.dispatch(REMOVE, remove.clone()).await.unwrap(),
        json!([])
    );
    assert_eq!(site.calls().len(), calls);
    assert!(token_for(&core, &site.base).is_none());
    assert!(authorize(&core, &cover, Some(&stable)).await.is_err());
    assert!(core
        .dispatch("kikoeru:listWorks", json!({"rootId":id}))
        .await
        .is_err());
    assert_eq!(
        core.dispatch("kikoeru:accounts", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    // Even a very fast reconnect must not let a late response re-grant a URL.
    assert_eq!(
        core.dispatch("kikoeru:connect", login("A")).await.unwrap()["root"]["id"],
        id
    );
    assert!(catalog::page(&core, &root, json!({"works":[{"id":42}]}), 1, 50).is_err());
    assert!(authorize(&core, &cover, Some(&stable)).await.is_err());
    core.dispatch(REMOVE, remove.clone()).await.unwrap();
    drop(core);
    let core = open();
    assert_eq!(roots(&core).await, json!([]));
    assert_eq!(
        core.dispatch("kikoeru:accounts", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    assert!(core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .is_err());
    let other = core.dispatch("kikoeru:connect", login("B")).await.unwrap();
    assert_ne!(other["root"]["id"], id);
    assert_eq!(
        core.dispatch("library:listWorks", works.clone())
            .await
            .unwrap(),
        json!([])
    );
    assert_eq!(
        core.dispatch("playback:getState", json!(audio))
            .await
            .unwrap(),
        Value::Null
    );
    let other_id = other["root"]["id"].as_u64().unwrap();
    let other_work = remember(other_id);
    core.dispatch("playback:rememberWork", other_work.clone())
        .await
        .unwrap();
    core.dispatch(
        "playback:saveState",
        json!({"workId":other_work["work"]["id"],
        "relativePath":"a.mp3","filePath":audio,"positionMs":7000,"durationMs":10000}),
    )
    .await
    .unwrap();
    // Switching directly back to A must recover its own root. Removing A
    // again must not collide with either account's previous history key.
    let mut switch_back = login("A");
    switch_back["rootId"] = other["root"]["id"].clone();
    assert_eq!(
        core.dispatch("kikoeru:connect", switch_back).await.unwrap()["root"]["id"],
        id
    );
    core.dispatch(REMOVE, remove).await.unwrap();
    assert_eq!(
        core.dispatch("kikoeru:connect", login("A")).await.unwrap()["root"]["id"],
        id
    );
    assert_eq!(
        core.dispatch("library:listWorks", works).await.unwrap(),
        before
    );
    assert_eq!(
        core.dispatch("playback:getState", json!(audio))
            .await
            .unwrap()["positionMs"],
        3000
    );
    assert_eq!(
        core.dispatch("favorite:list", Value::Null).await.unwrap()[0]["remote"],
        snapshot
    );
    assert_eq!(
        core.dispatch("kikoeru:connect", login("B")).await.unwrap()["root"]["id"],
        other_id
    );
    assert_eq!(
        core.dispatch("playback:getState", json!(audio))
            .await
            .unwrap()["positionMs"],
        7000
    );
}

#[tokio::test]
async fn a_blocked_http_account_can_only_be_removed_by_its_saved_address() {
    let dir = tempdir().unwrap();
    let core =
        Core::with_key_source(dir.path().into(), || panic!("removal opened the keychain")).unwrap();
    let base = "http://nas.local:8888/k";
    {
        let db = database(&core).unwrap();
        db.execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'listener',x'00')",
            [base],
        )
        .unwrap();
        db.execute(
            "INSERT INTO library_roots(type,path,name,updated_at) VALUES ('kikoeru',?1,'old',1)",
            [base],
        )
        .unwrap();
    }
    let remove = |url: &str| core.dispatch(REMOVE, json!({"serverUrl":url}));
    assert!(remove("http://nas.local:8888/k/works").await.is_err());
    assert_eq!(roots(&core).await[0]["path"], base);
    assert_eq!(remove(base).await.unwrap(), json!([]));
    assert_eq!(
        core.dispatch("kikoeru:accounts", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    assert!(remove(base).await.is_err());
    assert!(normalize(base).unwrap_err().contains("HTTPS"));
}

#[tokio::test]
async fn removing_an_inactive_guest_clears_only_its_route_and_preserves_the_other_sources() {
    let dir = tempdir().unwrap();
    let core =
        Core::with_key_source(dir.path().into(), || panic!("removal opened the keychain")).unwrap();
    let target = "http://192.168.1.10:8888";
    let other = "https://library.example/nas";
    {
        let db = database(&core).unwrap();
        library::upsert_remote(&db, target, "LAN", false).unwrap();
        library::upsert_remote(&db, other, "WAN", false).unwrap();
        library::upsert_remote(&db, MIRRORS[0], "ASMR", true).unwrap();
        db.execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'listener',x'00')",
            [MIRRORS[0]],
        )
        .unwrap();
    }
    let route = json!({"service":"kikoeru","primary":other,"alternate":target,"mode":"alternate"});
    assert_eq!(
        core.dispatch("routes:save", route.clone()).await.unwrap()["alternate"],
        target
    );
    let before = roots(&core).await;
    for invalid in [
        Value::Null,
        json!(false),
        json!(""),
        json!(MIRRORS[0]),
        json!("http://www.asmr.one/works"),
        json!("file:///tmp/foo"),
        json!(format!("{target}?a=b")),
        json!("http://127.0.0.1:8888"),
    ] {
        assert!(core
            .dispatch(REMOVE, json!({"serverUrl":invalid}))
            .await
            .is_err());
    }
    assert_eq!(roots(&core).await, before);
    let after = core
        .dispatch(REMOVE, json!({"serverUrl":target}))
        .await
        .unwrap();
    assert_eq!(after, roots(&core).await);
    let expected: Vec<_> = before
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["path"] != target)
        .collect();
    assert_eq!(after, json!(expected));
    let status = core.dispatch("routes:get", route).await.unwrap();
    assert_eq!(status["alternate"], "");
    assert_eq!(status["choices"], json!([]));
    assert_eq!(status["mode"], "auto");
    let db = database(&core).unwrap();
    assert!(db
        .prepare("SELECT 1 FROM kikoeru_accounts WHERE base=?")
        .unwrap()
        .exists([MIRRORS[0]])
        .unwrap());
}

#[tokio::test]
async fn a_failed_remove_rolls_back_and_an_alternate_login_can_be_removed_on_its_own() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let primary = nas_site("first").await;
    let alternate = nas_site("second").await;
    let login = json!({"serverUrl":primary.base,"username":"reader","password":"test"});
    core.dispatch("kikoeru:connect", login).await.unwrap();
    let route = json!({"service":"kikoeru","primary":primary.base,"alternate":alternate.base,
        "mode":"alternate","username":"reader","password":"test"});
    core.dispatch("routes:save", route.clone()).await.unwrap();
    let before = roots(&core).await;
    assert_eq!(before.as_array().unwrap().len(), 1);
    database(&core)
        .unwrap()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_remove AFTER DELETE ON kikoeru_accounts
         BEGIN SELECT RAISE(FAIL,'fixture failure'); END;",
        )
        .unwrap();
    assert!(core
        .dispatch(REMOVE, json!({"serverUrl":primary.base}))
        .await
        .is_err());
    assert_eq!(roots(&core).await, before);
    assert!(token_for(&core, &primary.base).is_some());
    assert_eq!(
        core.dispatch("routes:get", route.clone()).await.unwrap()["alternate"],
        alternate.base
    );
    database(&core)
        .unwrap()
        .execute_batch("DROP TRIGGER reject_remove")
        .unwrap();
    assert_eq!(
        core.dispatch(REMOVE, json!({"serverUrl":alternate.base}))
            .await
            .unwrap(),
        before
    );
    assert!(token_for(&core, &alternate.base).is_none());
    assert!(token_for(&core, &primary.base).is_some());
    assert_eq!(
        core.dispatch("routes:get", route).await.unwrap()["alternate"],
        ""
    );
}

#[tokio::test]
async fn a_remove_during_login_cannot_recreate_the_deleted_account() {
    use tokio::sync::Notify;
    let arrived = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let site = Site::new_async({
        let (arrived, release) = (arrived.clone(), release.clone());
        move |req| {
            let (arrived, release) = (arrived.clone(), release.clone());
            async move {
                match req.path.as_str() {
                    "/api/health" => "OK".into_response(),
                    "/api/auth/me" => {
                        arrived.notify_one();
                        release.notified().await;
                        Json(json!({"token":"fixture"})).into_response()
                    }
                    _ => Json(json!({"works":[]})).into_response(),
                }
            }
        }
    })
    .await;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    library::upsert_remote(&database(&core).unwrap(), &site.base, "guest", false).unwrap();
    let pending = tokio::spawn({
        let core = core.clone();
        let login = json!({"serverUrl":site.base,"username":"A","password":"test"});
        async move { core.dispatch("kikoeru:connect", login).await }
    });
    tokio::time::timeout(Duration::from_secs(5), arrived.notified())
        .await
        .unwrap();
    core.dispatch(REMOVE, json!({"serverUrl":site.base}))
        .await
        .unwrap();
    release.notify_one();
    assert!(pending.await.unwrap().is_err());
    assert_eq!(
        core.dispatch("kikoeru:accounts", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    assert_eq!(roots(&core).await, json!([]));
}

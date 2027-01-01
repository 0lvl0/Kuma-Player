use super::*;

fn fixture() -> (tempfile::TempDir, Arc<Core>) {
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::open(tmp.path().to_owned()).unwrap();
    core.db.lock().unwrap().execute_batch(
        "INSERT INTO library_roots(id,type,path,name,updated_at) VALUES
            (1,'local','/music','Music',''),(2,'kikoeru','https://example.org','Remote','');
         INSERT INTO works(id,stable_id,root_id,source_type,work_kind,work_path,language,
            audio_count,video_count,image_count,has_subtitles) VALUES
            (1,'local:1',1,'local','folder','/music','ja',2,1,1,0),
            (2,'kikoeru:root-2:42',2,'kikoeru','folder','https://example.org','ja',2,1,1,0);
         INSERT INTO media_files(work_id,sort_order,type,path,relative_path,size_bytes,duration_ms,remote_id) VALUES
            (1,0,'audio','/music/a','a',0,NULL,NULL),
            (1,1,'audio','/music/b','b',0,100,NULL),
            (1,2,'video','/music/c','c',0,200,NULL),
            (1,3,'image','/music/d','d',0,10,NULL),
            (2,0,'audio','https://example.org/a','a',0,NULL,'A'),
            (2,1,'audio','https://example.org/b','b',0,100,'B'),
            (2,2,'video','https://example.org/c','c',0,200,'C'),
            (2,3,'image','https://example.org/d','d',0,10,'D');"
    ).unwrap();
    (tmp, core)
}

// Independent reference: the full card query from before amortization.
fn assert_cards(db: &Connection) {
    let mut q = db.prepare(
        "SELECT w.progress,w.last_track,
         coalesce((SELECT sum(min(coalesce(pp.position_ms,0),coalesce(nullif(pp.duration_ms,0),f.duration_ms)))*1.0 /
            sum(coalesce(nullif(pp.duration_ms,0),f.duration_ms))
            FROM media_files f LEFT JOIN playback_positions pp ON f.path=pp.file_path
            WHERE f.work_id=w.id AND f.type IN ('audio','video') AND
              coalesce(nullif(pp.duration_ms,0),f.duration_ms)>0 AND (w.source_type='kikoeru' OR pp.position_ms>0)),0),
         (SELECT f.relative_path FROM media_files f JOIN playback_positions pp ON pp.file_path=f.path
            WHERE f.work_id=w.id AND f.type IN ('audio','video') AND pp.position_ms>0
            ORDER BY pp.updated_at DESC,pp.rowid DESC LIMIT 1)
         FROM works w"
    ).unwrap();
    let mut rows = q.query([]).unwrap();
    while let Some(row) = rows.next().unwrap() {
        assert_eq!(row.get::<_, f64>(0).unwrap(), row.get::<_, f64>(2).unwrap());
        assert_eq!(
            row.get::<_, Option<String>>(1).unwrap(),
            row.get::<_, Option<String>>(3).unwrap()
        );
    }
}

fn local(core: &Core, db: &Connection, pos: u64) {
    save(
        core,
        db,
        &json!({"filePath":"/music/a","positionMs":pos,"durationMs":100}),
    )
    .unwrap();
    assert_cards(db);
}

fn remote() -> Value {
    json!({"workId":"kikoeru:root-2:42","relativePath":"a","mediaId":"A","type":"audio",
        "positionMs":42,"durationMs":100})
}

#[test]
fn cached_card_matches_full_query_on_zeroes_seeks_unknown_and_corrected_lengths() {
    assert!(!std::mem::needs_drop::<Summary>());
    assert!(std::mem::size_of::<Option<Summary>>() <= 128);
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    for base in ["/music", "https://example.org"] {
        for name in ["a", "b", "c", "a"] {
            let path = format!("{base}/{name}");
            for (pos, duration) in [
                (0, None),
                (5, None),
                (20, Some(0)),
                (210, Some(90)),
                (58, None),
                (47, Some(120)),
                (30, Some(0)),
                (0, Some(100)),
                (0, None),
                (77, Some(90)),
            ] {
                let p = json!({"filePath":path, "positionMs":pos,"durationMs":duration});
                assert_eq!(save(&core, &db, &p).unwrap()["ok"], true);
                assert!(core.playback_summary.lock().unwrap().is_some());
                let saved = request(&core, &db, "playback:getState", &p["filePath"]).unwrap();
                assert_eq!(saved["positionMs"], pos);
                assert_eq!(saved["durationMs"], p["durationMs"]);
                assert_cards(&db);
            }
        }
    }
}

#[test]
fn clock_reversal_and_same_millisecond_ties_use_the_original_rowid_order() {
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    db.execute_batch(
        "INSERT INTO playback_positions VALUES ('/music/b',10,100,'2300-01-01T00:00:00.000Z'),
          ('/music/c',20,200,'2300-01-01T00:00:00.000Z');",
    )
    .unwrap();
    for pos in [12, 80, 0, 75] {
        local(&core, &db, pos);
        assert_eq!(
            db.query_row("SELECT last_track FROM works WHERE id=1", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "c"
        );
    }
}

#[test]
fn same_path_in_multiple_slots_and_works_recomputes_each_occurrence() {
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    local(&core, &db, 15);
    db.execute_batch(
        "UPDATE media_files SET path='/music/a' WHERE (work_id=1 AND sort_order=1)
          OR (work_id=2 AND sort_order=2);",
    )
    .unwrap();
    for pos in [10, 0, 250] {
        save(&core, &db, &json!({"filePath":"/music/a","positionMs":pos})).unwrap();
        assert_cards(&db);
        assert!(core.playback_summary.lock().unwrap().is_none());
    }
}

#[test]
fn local_and_external_commits_invalidate_the_current_snapshot() {
    let (tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    let other = Connection::open(tmp.path().join("library.sqlite")).unwrap();
    local(&core, &db, 50);
    db.execute(
        "INSERT INTO playback_positions VALUES ('/music/b',10,100,'2020')",
        [],
    )
    .unwrap();
    local(&core, &db, 55);
    other
        .execute(
            "UPDATE playback_positions SET position_ms=90 WHERE file_path='/music/b'",
            [],
        )
        .unwrap();
    local(&core, &db, 65);
    other
        .execute(
            "UPDATE media_files SET path='/music/new' WHERE work_id=1 AND sort_order=1",
            [],
        )
        .unwrap();
    local(&core, &db, 75);
    assert_cards(&other);
    assert_eq!(
        other
            .query_row("SELECT progress FROM works WHERE id=1", [], |r| r
                .get::<_, f64>(0))
            .unwrap(),
        0.75
    );
}

#[test]
fn namesake_link_refresh_never_moves_progress_onto_a_retained_path() {
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    let work = "kikoeru:root-2:42";
    let a = "https://example.org/a";
    let b = "https://example.org/b";
    let renewed = "https://example.org/b?next";
    db.execute_batch(
        "UPDATE media_files SET relative_path='a',remote_id='A' WHERE work_id=2 AND type='audio';
        INSERT INTO playback_positions VALUES ('https://example.org/a',18200,90000,'2026');",
    )
    .unwrap();
    let refresh = |urls: &[&str]| {
        let tracks: Vec<_> = urls
            .iter()
            .map(|url| json!({"id":"A","type":"audio","relativePath":"a","path":url}))
            .collect();
        let tx = db.unchecked_transaction().unwrap();
        refresh_track_links(&tx, work, &tracks).unwrap();
        tx.commit().unwrap();
    };
    let position = |url: &str| native_position(&core, &db, &json!(url));
    refresh(&[b, a]);
    assert_eq!(position(b), None);
    assert_eq!(position(a), Some((18200, Some(90000))));
    db.execute(
        "INSERT INTO playback_positions VALUES (?,3100,32000,'2025')",
        [b],
    )
    .unwrap();
    refresh(&[renewed, a]);
    assert_eq!(position(b), None);
    assert_eq!(position(renewed), Some((3100, Some(32000))));
    assert_eq!(position(a), Some((18200, Some(90000))));
    refresh(&[renewed]);
    assert_eq!(position(renewed), Some((3100, Some(32000))));
    let unknown = "https://example.org/other";
    refresh(&[unknown]);
    assert_eq!(position(unknown), None);
    assert_eq!(position(a), Some((18200, Some(90000))));
    assert_eq!(position(renewed), Some((3100, Some(32000))));
}

#[test]
fn namesake_web_checkpoints_require_an_exact_unambiguous_path() {
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    db.execute(
        "UPDATE media_files SET relative_path='a',remote_id='A' WHERE work_id=2 AND type='audio'",
        [],
    )
    .unwrap();
    let mut input = remote();
    for (suffix, pos) in [("a", 18), ("b", 3)] {
        input["filePath"] = json!(format!("https://example.org/{suffix}"));
        input["positionMs"] = json!(pos);
        assert_eq!(save(&core, &db, &input).unwrap()["ok"], true);
        assert_cards(&db);
    }
    for unknown in ["https://example.org/c", "https://example.org/deleted"] {
        input["filePath"] = json!(unknown);
        assert_eq!(save(&core, &db, &input).unwrap()["ok"], false);
    }
    assert_eq!(
        native_position(&core, &db, &json!("https://example.org/a")),
        Some((18, Some(100)))
    );
    assert_eq!(
        native_position(&core, &db, &json!("https://example.org/b")),
        Some((3, Some(100)))
    );
}

#[test]
fn remote_duplicates_save_one_position_only_if_all_matches_share_a_path() {
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    let mut p = remote();
    p["filePath"] = json!("https://example.org/a");
    db.execute_batch(
        "UPDATE media_files SET path='https://example.org/a',relative_path='a',remote_id='A'
            WHERE work_id=2 AND sort_order=1;
         UPDATE media_files SET type='audio',relative_path='a',remote_id='A'
            WHERE work_id=2 AND sort_order=2;",
    )
    .unwrap();

    // The first two matches agree, but a third path makes the request ambiguous.
    let before = db.total_changes();
    assert_eq!(save(&core, &db, &p).unwrap(), json!({"ok":false}));
    assert_eq!(db.total_changes(), before);
    assert_eq!(files::recent(&core, &db).unwrap(), json!([]));

    db.execute(
        "UPDATE media_files SET remote_id='C' WHERE work_id=2 AND sort_order=2",
        [],
    )
    .unwrap();
    for position in [0, 42, 21] {
        p["positionMs"] = json!(position);
        let saved = save(&core, &db, &p).unwrap();
        assert_eq!(saved["ok"], true);
        // Both directory entries contribute to the card, with one shared position.
        assert_eq!(saved["progress"], position as f64 * 2. / 400.);
        let state = request(&core, &db, "playback:getState", &p["filePath"]).unwrap();
        assert_eq!(state["positionMs"], position);
        assert_eq!(
            files::recent(&core, &db).unwrap().as_array().unwrap().len(),
            usize::from(position > 0)
        );
        assert_cards(&db);
    }
    p["mediaId"] = Value::Null;
    let before = db.total_changes();
    assert_eq!(save(&core, &db, &p).unwrap()["ok"], false);
    assert_eq!(db.total_changes(), before);
}

#[test]
fn scoped_shared_path_only_marks_the_played_work_recent_through_reindex() {
    let (tmp, core) = fixture();
    let path = "https://example.org/a";
    let mut queued = json!({"rootId":2,"queueOnly":true,"work":{
        "id":"kikoeru:root-2:43","sourceType":"kikoeru","workKind":"folder","language":"ja",
        "metadataJson":{"provider":"kikoeru"},"progress":0,"subtitleFiles":[],
        "mediaFiles":[{"type":"audio","relativePath":"also-a","path":path,"url":path},
            {"type":"audio","relativePath":"own","path":"https://example.org/own","url":"https://example.org/own"}]
    }});
    {
        let db = core.db.lock().unwrap();
        remember(&core, &db, &queued).unwrap();
        assert_eq!(save(&core, &db, &remote()).unwrap()["progress"], 42. / 400.);
        let recent = files::recent(&core, &db).unwrap();
        assert_eq!(recent.as_array().unwrap().len(), 1);
        assert_eq!(recent[0]["id"], remote()["workId"]);
        let sibling = files::detail(&core, &db, "kikoeru:root-2:43").unwrap();
        assert!(sibling["mediaFiles"][0]["durationMs"].is_null());
    }
    drop(core);
    let core = Core::open(tmp.path().to_owned()).unwrap();
    let db = core.db.lock().unwrap();
    let recent = files::recent(&core, &db).unwrap();
    assert_eq!(recent.as_array().unwrap().len(), 1);
    // A changed manifest forces the queued work's summary to be rebuilt.
    queued["work"]["mediaFiles"][0]["sizeBytes"] = json!(123);
    assert!(remember(&core, &db, &queued).unwrap()["lastPlayedAt"].is_null());
    assert_eq!(files::recent(&core, &db).unwrap(), recent);

    // A zero checkpoint for another track follows the single-file fast path.
    let zero = json!({"workId":"kikoeru:root-2:43","relativePath":"own","type":"audio",
        "positionMs":0,"durationMs":100});
    assert_eq!(save(&core, &db, &zero).unwrap()["progress"], 0.);
    assert_eq!(files::recent(&core, &db).unwrap(), recent);

    // Path-only writers retain their existing behavior across all indexed works.
    let p = json!({"filePath":path,"positionMs":57,"durationMs":100});
    assert_eq!(save(&core, &db, &p).unwrap()["ok"], true);
    let recent = files::recent(&core, &db).unwrap();
    assert_eq!(recent.as_array().unwrap().len(), 2);
    let sibling = files::detail(&core, &db, "kikoeru:root-2:43").unwrap();
    assert_eq!(sibling["mediaFiles"][0]["durationMs"], 100);
    assert!(recent
        .as_array()
        .unwrap()
        .iter()
        .all(|card| card["lastPlayedAt"].is_string()));
    assert_cards(&db);
}

#[test]
fn remote_reindex_can_restore_an_unshared_position_before_first_play() {
    let (_tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    db.execute_batch(
        "UPDATE media_files SET path='https://example.org/b',relative_path='b'
           WHERE work_id=2 AND sort_order=0;
         INSERT INTO playback_positions VALUES ('https://example.org/b',31,100,'2020');",
    )
    .unwrap();
    progress(&db, 2).unwrap();
    let recent = files::recent(&core, &db).unwrap();
    assert_eq!(recent[0]["progress"], 62. / 400.);
    assert!(recent[0]["lastPlayedAt"].is_null());
    assert_cards(&db);
}

#[test]
fn remote_hint_rechecks_selector_uniqueness_rotated_urls_and_removed_roots() {
    let (tmp, core) = fixture();
    let db = core.db.lock().unwrap();
    let other = Connection::open(tmp.path().join("library.sqlite")).unwrap();
    db.execute(
        "UPDATE media_files SET relative_path='a' WHERE work_id=2 AND sort_order=1",
        [],
    )
    .unwrap();
    let p = remote();
    for _ in 0..2 {
        assert_eq!(save(&core, &db, &p).unwrap()["progress"], 42.0 / 400.0);
    }
    let mut ambiguous = p.clone();
    ambiguous["mediaId"] = Value::Null;
    assert_eq!(save(&core, &db, &ambiguous).unwrap()["ok"], false);
    other.execute("UPDATE media_files SET path='https://example.org/new' WHERE work_id=2 AND sort_order=0",[]).unwrap();
    assert_eq!(save(&core, &db, &p).unwrap()["ok"], true);
    assert_eq!(
        request(
            &core,
            &db,
            "playback:getState",
            &json!("https://example.org/new")
        )
        .unwrap()["positionMs"],
        42
    );
    other
        .execute(
            "UPDATE media_files SET remote_id='A' WHERE work_id=2 AND sort_order=1",
            [],
        )
        .unwrap();
    assert_eq!(save(&core, &db, &p).unwrap()["ok"], false);
    db.execute(
        "UPDATE media_files SET remote_id='B' WHERE work_id=2 AND sort_order=1",
        [],
    )
    .unwrap();
    assert_eq!(save(&core, &db, &p).unwrap()["ok"], true);
    db.execute("UPDATE library_roots SET status='removed' WHERE id=2", [])
        .unwrap();
    assert_eq!(save(&core, &db, &p).unwrap()["ok"], false);
}

#[test]
fn rollback_and_restart_keep_position_and_card_in_sync() {
    let (tmp, core) = fixture();
    {
        let db = core.db.lock().unwrap();
        local(&core, &db, 63);
        let p = json!({"filePath":"/music/a","positionMs":78,"durationMs":500});
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON works
            BEGIN SELECT RAISE(ABORT, 'failed'); END;",
        )
        .unwrap();
        assert!(save(&core, &db, &p).is_err());
        db.execute_batch("DROP TRIGGER fail_update; PRAGMA query_only=ON;")
            .unwrap();
        assert!(save(&core, &db, &p).is_err());
        assert_cards(&db);
    }
    drop(core);
    let core = Core::open(tmp.path().to_owned()).unwrap();
    let db = core.db.lock().unwrap();
    let state = request(&core, &db, "playback:getState", &json!("/music/a")).unwrap();
    assert_eq!(state["positionMs"], 63);
    assert_eq!(state["durationMs"], 100);
    assert_cards(&db);
    local(&core, &db, 74);
}

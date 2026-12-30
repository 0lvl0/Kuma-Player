//! Run with cargo test --release -p kuma-core checkpoint_cost -- --ignored --nocapture.
//! Install this same test in the comparison revision. Use distinct rows so
//! the size of the catalog, not just that of the playback queue, grows.
use super::*;
use crate::{kikoeru, playback::Track};
use sha2::{Digest, Sha256};
use std::time::Instant;

#[tokio::test]
#[ignore = "release benchmark, not a time-based CI assertion"]
async fn checkpoint_cost() {
    for remote in [false, true] {
        for count in [40, 1_000, 10_000] {
            let tmp = tempfile::tempdir().unwrap();
            let core = Core::open(tmp.path().to_owned()).unwrap();
            core.start_media().await.unwrap();
            let (source, id, root) = if remote {
                ("kikoeru", "kikoeru:root-1:42", "https://example.org")
            } else {
                ("local", "local:42", "/music")
            };
            {
                let db = core.db.lock().unwrap();
                db.execute(
                    "INSERT INTO library_roots(type,path,name,updated_at) VALUES(?1,?2,'demo','')",
                    [source, root],
                )
                .unwrap();
                db.execute(
                    "INSERT INTO works(stable_id,root_id,source_type,work_kind,work_path,language,
                    audio_count,video_count,image_count,has_subtitles)
                    VALUES(?1,1,?2,'folder',?3,'ja',?4,0,0,0)",
                    params![id, source, root, count],
                )
                .unwrap();
                db.execute(
                    "WITH RECURSIVE tracks(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM tracks WHERE i<?1)
                    INSERT INTO media_files(work_id,sort_order,type,path,relative_path,size_bytes,duration_ms,remote_id)
                    SELECT 1,i,'audio',?2||'/'||i||'.mp3',i||'.mp3',0,3600000,'id:'||i FROM tracks",
                    params![count, root],
                ).unwrap();
                db.execute(
                    "INSERT INTO playback_positions SELECT path,1800000,3600000,'2020-01-01'
                     FROM media_files WHERE sort_order%4=1",
                    [],
                )
                .unwrap();
            }
            let scope = kikoeru::playback_scopes(&core).unwrap().remove(&1);
            let path = format!("{root}/{count}.mp3");
            let url = if remote {
                let digest = Sha256::digest(path.as_bytes());
                core.db
                    .lock()
                    .unwrap()
                    .execute(
                        "INSERT INTO kikoeru_resources(scope,digest,work_id) VALUES (?1,?2,?3)",
                        params![scope, &digest[..], id],
                    )
                    .unwrap();
                path.clone()
            } else {
                core.media.indexed(1, Some(count), &path)
            };
            let item: Track = serde_json::from_value(json!({
                "workId":id,"url":url,"relativePath":format!("{count}.mp3"),
                "type":"audio","mediaId":format!("id:{count}")
            }))
            .unwrap();
            // This is the synchronous critical section of Queue::checkpoint.
            // It includes live grant validation, path resolution and WAL commit.
            let checkpoint = |pos| {
                let db = core.db.lock().unwrap();
                let path = core
                    .media
                    .native_path(&db, &item, scope.as_deref(), false)
                    .unwrap();
                let result = save_native(&core, &db, &item, path, pos, Some(3_600_000)).unwrap();
                assert_eq!(result.is_some(), remote);
            };
            let start = Instant::now();
            checkpoint(1);
            let first = start.elapsed().as_secs_f64() * 1e6;
            let mut samples = Vec::with_capacity(200);
            for n in 1..=210 {
                let start = Instant::now();
                checkpoint(n * 5_000);
                if n > 10 {
                    samples.push(start.elapsed().as_secs_f64() * 1e6);
                }
            }
            samples.sort_by(f64::total_cmp);
            let db = core.db.lock().unwrap();
            assert_eq!(
                db.query_row(
                    "SELECT position_ms FROM playback_positions WHERE file_path=?1",
                    [&path],
                    |r| r.get::<_, u64>(0)
                )
                .unwrap(),
                1_050_000
            );
            let total = if remote { count } else { count / 4 + 1 };
            let expected = (count / 4 * 1_800_000 + 1_050_000) as f64 / (total * 3_600_000) as f64;
            let progress = db
                .query_row("SELECT progress FROM works", [], |r| r.get::<_, f64>(0))
                .unwrap();
            assert_eq!(progress, expected);
            println!("checkpoint {source:7} n={count:5} first_us={first:8.2} p50_us={:8.2} p95_us={:8.2} mean_us={:8.2}",
                samples[99], samples[189], samples.iter().sum::<f64>() / 200.);
        }
    }
}

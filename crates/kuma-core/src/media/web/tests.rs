use super::{BYTES, COUNT, MAX_URL};
use crate::{media::Source, Core};
use serde_json::{json, Value};

#[tokio::test]
async fn signed_links_survive_eviction_and_pressure_without_a_per_visit_registry() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let scope = "test-user";
    let remote = |i| format!("https://server.invalid/opaque/{i}?signature=secret%2F%3D&v=1");
    let track = json!({"sizeBytes": 4444, "relativePath":"album/01.mp3"});
    let issue = |i| {
        core.media
            .named_remote(&remote(i), None, scope, i % 2 == 0, &track)
    };
    let first = issue(0);
    let cover = issue(1);
    assert_eq!(first, issue(0));
    assert_eq!(cover, issue(1));
    assert!(first.ends_with("file.mp3"));
    for i in 2..10_000 {
        issue(i);
    }
    let stats = core.media_stats();
    assert!(stats.as_object().unwrap().values().all(Value::is_u64));
    assert_eq!(stats["remoteRoutes"], COUNT);
    assert!(stats["remoteRouteBytes"].as_u64().unwrap() <= BYTES as u64);
    assert!(core.media.sources.read().unwrap().is_empty());
    assert_eq!(core.durable_url(&cover), Some(remote(1)));
    assert!(!cover.contains("server.invalid") && !cover.contains("secret"));
    let args = json!({"filePath":first,"positionMs":98,"durationMs":120});
    assert_eq!(
        core.dispatch("playback:saveState", args).await.unwrap()["ok"],
        true
    );
    core.handle_memory_pressure();
    assert_eq!(core.media_stats()["remoteRouteBytes"], 0);
    assert_eq!(core.media_stats()["remoteRoutes"], 0);
    assert_eq!(core.durable_url(&first), Some(remote(0)));
    let new = issue(0);
    assert_ne!(new, first);
    let state = core
        .dispatch("playback:getState", json!(new))
        .await
        .unwrap();
    assert_eq!(state["positionMs"], 98);
    for address in [&first, &new] {
        let Some(Source::Remote(r)) = core.media.lookup(address) else {
            panic!()
        };
        assert_eq!(r.mime, Some("audio/mpeg"));
        assert!(r.cache);
        assert_eq!(r.key, super::super::media_key(scope, &remote(0), &track));
    }
}

#[tokio::test]
async fn large_links_fit_progress_and_byte_budgets_and_invalid_envelopes_never_resolve() {
    use axum::{extract::OriginalUri, routing::get, Router};
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let scope = "synthetic";
    let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let path = format!("http://{}/cover.jpg?signature=", tcp.local_addr().unwrap());
    let app = Router::new().route(
        "/cover.jpg",
        get(|OriginalUri(uri): OriginalUri| async move { uri.query().unwrap().len().to_string() }),
    );
    let server = tokio::spawn(async move { axum::serve(tcp, app).await.unwrap() });
    let url = |i: u8| format!("{path}{}{}", "q".repeat(MAX_URL - path.len() - 2), i);
    let raw = url(10);
    assert_eq!(raw.len(), MAX_URL);
    let first = core.remote_url(&raw, None, scope, false);
    assert!(first.len() <= 45_200);
    assert!(core.media.valid_queue_url(&first));
    assert!(core.media.valid_queue_url(&raw));
    for invalid in [
        format!("{first}?test"),
        format!("{raw}x"),
        first.replace("127.0.0.1", "example.invalid"),
        first.replace("/image", "/"),
    ] {
        assert!(!core.media.valid_queue_url(&invalid));
    }
    for i in 11..=18 {
        core.remote_url(&url(i), None, scope, false);
    }
    let (count, bytes) = core.media.web.stats();
    assert!(count > 0 && count < COUNT);
    assert!(bytes <= BYTES);
    assert_eq!(core.durable_url(&first), Some(raw.clone()));
    let expected = raw.split_once('?').unwrap().1.len().to_string();
    assert_eq!(
        core.http
            .get(&first)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        expected
    );
    server.abort();
    let durable = &raw[..16_384];
    let address = core.remote_url(durable, None, scope, true);
    assert!(address.len() > 16_384 && address.len() < 32_768);
    assert_eq!(
        core.dispatch(
            "playback:saveState",
            json!({"filePath":address,"positionMs":123})
        )
        .await
        .unwrap()["ok"],
        true
    );
    assert_eq!(
        core.dispatch("playback:getState", json!(durable))
            .await
            .unwrap()["positionMs"],
        123
    );
    let too_long = &raw[..16_385];
    for invalid in [
        too_long.to_owned(),
        core.remote_url(too_long, None, scope, true),
    ] {
        assert!(core
            .dispatch("playback:getState", json!(invalid))
            .await
            .is_err());
    }
    assert!(core
        .media
        .try_named_remote(&format!("{raw}x"), None, scope, false, &Value::Null)
        .is_none());
    let id = first.rsplit('/').nth(1).unwrap();
    let (header, encoded) = id.split_once('.').unwrap();
    for invalid in [
        header.to_string(),
        id.strip_prefix("image").unwrap().to_string(),
        format!("{header}.{}", &encoded[1..]),
        format!("{header}.{}", "A".repeat(super::MAX_ENCODED + 1)),
        format!("image{}.{}", "0".repeat(64), encoded),
    ] {
        assert!(core.media.source(&invalid).is_none());
    }
    let other = Core::open(temp.path().join("other")).unwrap();
    other.remote_url(&raw, None, scope, false);
    assert!(other.media.source(id).is_none());
}

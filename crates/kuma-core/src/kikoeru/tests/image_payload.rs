use super::*;
use axum::body::Body;
use std::convert::Infallible;

fn chunked(bytes: Bytes, mime: Option<&str>) -> Response {
    // Keep Content-Length absent and split the image signature across frames.
    let mut response = Response::builder();
    if let Some(mime) = mime {
        response = response.header(header::CONTENT_TYPE, mime);
    }
    response
        .body(Body::from_stream(futures_util::stream::iter([
            Ok::<_, Infallible>(bytes.slice(..2)),
            Ok(bytes.slice(2..)),
        ])))
        .unwrap()
}

#[tokio::test]
async fn chunked_and_opaque_images_reuse_only_complete_authorized_files_after_restart() {
    let mut encoded = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(1200, 24)
        .write_to(&mut encoded, image::ImageFormat::Jpeg)
        .unwrap();
    let expected = Bytes::from(encoded.into_inner());
    let jpg = expected.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            let works: Vec<_> = (1..=9).map(|id| json!({"id":id,"title":"测试"})).collect();
            Json(json!({"works":works})).into_response()
        }
        "/api/cover/1" => chunked(jpg.clone(), Some("image/jpeg")),
        "/api/cover/2" => chunked(jpg.clone(), Some("Application/Octet-Stream; name=photo")),
        "/api/cover/3" => chunked(jpg.clone(), None),
        "/api/cover/4" => (
            [(header::CONTENT_TYPE, "application/octet-stream")],
            jpg.clone(),
        )
            .into_response(),
        "/api/cover/5" => (
            [(header::CACHE_CONTROL, "no-store")],
            chunked(jpg.clone(), Some("application/octet-stream")),
        )
            .into_response(),
        "/api/cover/6" => chunked(jpg.slice(..jpg.len() - 2), Some("image/jpeg")),
        "/api/cover/7" => chunked(jpg.clone(), Some("text/plain")),
        "/api/cover/8" => chunked(Bytes::from_static(b"opaque payload, not an image"), None),
        "/api/cover/9" => chunked(
            Bytes::from_static(b"unknown"),
            Some("application/octet-stream"),
        ),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let mut root = None;
    for pass in 1..=2 {
        let core = Core::open(temp.path().into()).unwrap();
        core.start_media().await.unwrap();
        if root.is_none() {
            let connected = core
                .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
                .await
                .unwrap();
            root = Some(connected["root"]["id"].clone());
        }
        let list = core
            .dispatch("kikoeru:listWorks", json!({"rootId":root}))
            .await
            .unwrap();
        for id in 1..=9 {
            let url = list["items"][id - 1]["coverPath"].as_str().unwrap();
            if pass == 1 && id <= 4 {
                let thumb = format!("{}/preview.jpg", url.rsplit_once('/').unwrap().0);
                let bytes = core
                    .http
                    .get(thumb)
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap();
                assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 600);
            } else if id <= 5 {
                assert_eq!(core.read_work_image(url).await.unwrap(), expected);
            } else {
                let reply = core.http.get(url).send().await.unwrap();
                let bytes = reply.bytes().await.unwrap();
                match id {
                    6 => assert_eq!(bytes, expected.slice(..expected.len() - 2)),
                    7 => assert_eq!(bytes, expected),
                    8 => assert_eq!(bytes, "opaque payload, not an image"),
                    _ => assert_eq!(bytes, "unknown"),
                }
            }
            let path = format!("/api/cover/{id}");
            let calls = site.calls().iter().filter(|r| r.path == path).count();
            assert_eq!(calls, if id <= 4 { 1 } else { pass }, "{path}");
        }
    }
}

#[tokio::test]
async fn oversized_chunked_cover_replays_the_prefix_and_keeps_the_same_stream() {
    let mut large = vec![0x45; (6 << 20) + 90_000];
    large[..3].copy_from_slice(&[0xff, 0xd8, 0xff]);
    large[6 << 20] = 0x67;
    large.push(0x89);
    let expected = Bytes::from(large);
    let data = expected.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42,"title":"测试"}]})).into_response()
        }
        "/api/cover/42" => chunked(data.clone(), Some("image/jpeg")),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let connected = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let list = core
        .dispatch(
            "kikoeru:listWorks",
            json!({"rootId":connected["root"]["id"]}),
        )
        .await
        .unwrap();
    let url = list["items"][0]["coverPath"].as_str().unwrap();
    let reply = core.http.get(url).send().await.unwrap();
    assert_eq!(reply.content_length(), None);
    assert_eq!(reply.bytes().await.unwrap(), expected);
    assert_eq!(
        site.calls()
            .iter()
            .filter(|r| r.path == "/api/cover/42")
            .count(),
        1
    );
}

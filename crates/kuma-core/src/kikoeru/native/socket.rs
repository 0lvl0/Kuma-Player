//! A short-lived Socket.IO 2.x / Engine.IO 3 text polling session.
//! Kikoeru grants scan access via a "success" event. An HTTP 200 or a
//! namespace connection alone is not permission to start a scan.
use reqwest::Client;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::timeout;
use url::Url;

const PROTOCOL: &str = "Kikoeru 扫描响应格式不兼容，请检查 Socket.IO 连接。";
const REQUEST: &str = "无法连接 Kikoeru 扫描服务，请检查网络和反向代理。";
const DENIED: &str = "未获得 Kikoeru 扫描权限，请检查管理员账号。";

pub(super) async fn scan(
    http: &Client,
    base: &str,
    token: Option<&str>,
    folder: &str,
) -> Result<(), String> {
    // Kikoeru passes aliases to the scanner as a comma-separated list.
    // Empty input would scan every library.
    if !super::valid_folder(folder) {
        return Err("媒体库别名无法限定扫描范围，请检查 Kikoeru 中的媒体库名称。".into());
    }
    let endpoint = Url::parse(&format!("{base}/socket.io/?EIO=3&transport=polling&b64=1"))
        .map_err(|_| PROTOCOL)?;
    let mut opening = endpoint.clone();
    if let Some(token) = token {
        opening.query_pairs_mut().append_pair("auth_token", token);
    }

    let mut session = None;
    let result = async {
        let handshake = async {
            let first = exchange(http, &opening, None).await?;
            let mut payload = first.as_str();
            let open = packet(&mut payload)?.strip_prefix('0').ok_or(PROTOCOL)?;
            let info: Value = serde_json::from_str(open).map_err(|_| PROTOCOL)?;
            let sid = info["sid"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 256)
                .ok_or(PROTOCOL)?;
            let url = session.insert(endpoint);
            url.query_pairs_mut().append_pair("sid", sid);
            if authorized(payload)? {
                return Ok(());
            }
            // The open, namespace connect and success packets can arrive
            // in one payload or in separate short polls.
            for _ in 0..8 {
                if authorized(&exchange(http, url, None).await?)? {
                    return Ok(());
                }
            }
            Err(PROTOCOL)
        };
        timeout(Duration::from_secs(12), handshake)
            .await
            .map_err(|_| "等待 Kikoeru 确认扫描权限超时。")??;
        let event = json!(["PERFORM_SCAN", {"rootFolders": [folder]}]);
        let body = frame(&format!("42{event}"));
        // Don't resubmit on an ambiguous network failure. The caller
        // confirms indexing separately through the works API.
        let reply = exchange(http, session.as_ref().ok_or(PROTOCOL)?, Some(body)).await?;
        if !reply.trim().eq_ignore_ascii_case("ok") {
            return Err(PROTOCOL);
        }
        Ok(())
    }
    .await;
    if let Some(url) = session {
        let _ = timeout(
            Duration::from_secs(2),
            exchange(http, &url, Some(frame("1"))),
        )
        .await;
    }
    result.map_err(str::to_owned)
}

// Never expose reqwest errors (which can include the login or session URL)
// or a server-supplied error payload to the renderer.
async fn exchange(http: &Client, url: &Url, body: Option<String>) -> Result<String, &'static str> {
    let request = match body {
        Some(data) => http
            .post(url.clone())
            .header("Content-Type", "text/plain;charset=UTF-8")
            .body(data),
        None => http.get(url.clone()),
    };
    let mut response = request
        .header("Cache-Control", "no-store")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| REQUEST)?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 => return Err(DENIED),
        _ => return Err(REQUEST),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| REQUEST)? {
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err(PROTOCOL);
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| PROTOCOL)
}

// Engine.IO 3's text payload uses JS string.length (UTF-16 code units).
fn frame(message: &str) -> String {
    format!("{}:{message}", message.encode_utf16().count())
}

fn packet<'a>(payload: &mut &'a str) -> Result<&'a str, &'static str> {
    let (length, data) = payload.split_once(':').ok_or(PROTOCOL)?;
    let mut remaining = length.parse::<usize>().map_err(|_| PROTOCOL)?;
    for (i, c) in data.char_indices() {
        remaining = remaining.checked_sub(c.len_utf16()).ok_or(PROTOCOL)?;
        if remaining == 0 {
            let (part, rest) = data.split_at(i + c.len_utf8());
            *payload = rest;
            return Ok(part);
        }
    }
    Err(PROTOCOL)
}

fn authorized(mut payload: &str) -> Result<bool, &'static str> {
    let mut accepted = false;
    while !payload.is_empty() {
        let part = packet(&mut payload)?;
        if let Some(body) = part.strip_prefix("42") {
            let event: Value = serde_json::from_str(body).map_err(|_| PROTOCOL)?;
            match event[0].as_str() {
                Some("success") => accepted = true,
                Some("error" | "unauthorized") => return Err(DENIED),
                _ => {}
            }
        } else if part.starts_with("44") || matches!(part, "41" | "1") {
            return Err(DENIED);
        }
    }
    Ok(accepted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::Query, http::Method, routing::any, Router};
    use std::collections::HashMap;
    use tokio::{net::TcpListener, sync::mpsc};

    #[test]
    fn polling_frames_count_utf16_and_require_success() {
        assert_eq!(frame("声🎧"), "3:声🎧");
        assert!(authorized(r#"2:4032:42["success",{"message":"成功🎧"}]"#).unwrap());
        assert!(!authorized("2:40").unwrap());
        assert!(authorized(r#"13:44"bad-token""#).is_err());
        for broken in ["42", "1:🎧", "0:X", "9:42", "3:42["] {
            assert!(authorized(broken).is_err());
        }
    }

    #[tokio::test]
    async fn polling_only_scans_the_selected_library_after_authorization() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let polling = move |method: Method,
                            Query(query): Query<HashMap<String, String>>,
                            body: String| {
            let tx = tx.clone();
            async move {
                let reply = if method == Method::POST {
                    "ok"
                } else if query.contains_key("sid") {
                    r#"32:42["success",{"message":"成功🎧"}]"#
                } else {
                    match query.get("auth_token").map(String::as_str) {
                        Some("fake") => r#"16:0{"sid":"sid_T"}2:40"#,
                        Some(_) => r#"16:0{"sid":"sid_T"}13:44"bad-token""#,
                        None => r#"16:0{"sid":"sid_T"}2:4032:42["success",{"message":"成功🎧"}]"#,
                    }
                };
                tx.send((query, body)).unwrap();
                reply
            }
        };
        let app = Router::new().route("/mount/socket.io/", any(polling));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/mount", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .unwrap();
        for invalid in ["", " ", "声库,其他库"] {
            assert!(scan(&client, &base, None, invalid).await.is_err());
        }
        assert!(rx.try_recv().is_err());
        for token in [Some("fake"), None, Some("bad-token")] {
            let result = scan(&client, &base, token, "声库🎧").await;
            let (first, body) = rx.try_recv().unwrap();
            assert_eq!(first["EIO"], "3");
            assert_eq!(first["transport"], "polling");
            assert_eq!(first["b64"], "1");
            assert_eq!(first.get("auth_token").map(String::as_str), token);
            assert!(body.is_empty());
            if token == Some("fake") {
                let (query, body) = rx.try_recv().unwrap();
                assert_eq!(query["sid"], "sid_T");
                assert!(body.is_empty());
            }
            if token == Some("bad-token") {
                assert_eq!(result.unwrap_err(), DENIED);
            } else {
                result.unwrap();
                let (query, body) = rx.try_recv().unwrap();
                assert_eq!(query["sid"], "sid_T");
                assert!(!query.contains_key("auth_token"));
                assert_eq!(body, r#"43:42["PERFORM_SCAN",{"rootFolders":["声库🎧"]}]"#);
            }
            assert_eq!(rx.try_recv().unwrap().1, "1:1");
            assert!(rx.try_recv().is_err());
        }
        server.abort();
    }
}

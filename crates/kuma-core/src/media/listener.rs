//! A suspended process can retain a live accept task with an unusable socket.
//! Only restart the listener. Capabilities, cached bytes and in-flight streams
//! belong to the gateway and must survive the repair.
use super::*;
use std::{io, net::SocketAddr, time::Duration};
use tokio::{io::AsyncWriteExt, net::TcpStream, task::JoinHandle, time::timeout};

const PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const UNAVAILABLE: &str = "本地媒体服务暂时不可用，请重试。";

pub(super) struct Server {
    addr: SocketAddr,
    marker: Uuid,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn healthy(&self) -> bool {
        !self.task.is_finished()
            && matches!(timeout(PROBE_TIMEOUT, self.probe()).await, Ok(Ok(true)))
    }

    async fn probe(&self) -> io::Result<bool> {
        // A pooled connection can still work after the listener stops accepting.
        // Always use a new loopback connection, without proxies, redirects or a
        // media capability (another process may have taken the port).
        let mut socket = TcpStream::connect(self.addr).await?;
        // Let the client close the connection after reading the marker. On
        // Windows a server-initiated close can reset a valid loopback response
        // before the client reads it, causing a needless listener restart.
        let request = format!("GET /health HTTP/1.1\r\nHost: {}\r\n\r\n", self.addr);
        socket.write_all(request.as_bytes()).await?;
        let marker = self.marker.to_string();
        let mut response = [0; 1024];
        let mut len = 0;
        while len < response.len() {
            let count = socket.read(&mut response[len..]).await?;
            if count == 0 {
                break;
            }
            len += count;
            let bytes = &response[..len];
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let body = &bytes[end + 4..];
                if body.len() >= marker.len() {
                    return Ok(bytes.starts_with(b"HTTP/1.1 200 ") && body == marker.as_bytes());
                }
            }
        }
        Ok(false)
    }
}

impl Gateway {
    pub(super) async fn ensure_listener(&self, core: &Arc<Core>) -> Result<bool, String> {
        // Serialize only startup and recovery. Never wait behind cache operations.
        let mut server = self.server.lock().await;
        let port = if let Some(old) = server.as_mut() {
            if old.healthy().await {
                return Ok(false);
            }
            if !old.task.is_finished() {
                old.task.abort();
                let _ = timeout(PROBE_TIMEOUT, &mut old.task)
                    .await
                    .map_err(|_| UNAVAILABLE)?;
            }
            // Retain the original port even if binding fails or this call is
            // cancelled. A subsequent retry must restore already issued URLs.
            old.addr.port()
        } else {
            0
        };

        let socket = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .map_err(|_| UNAVAILABLE)?;
        let addr = socket.local_addr().map_err(|_| UNAVAILABLE)?;
        self.prefix
            .get_or_init(|| format!("http://{addr}/kuma/{}/", Uuid::new_v4().simple()));
        let marker = Uuid::new_v4();
        let router = Router::new()
            .route("/kuma/{nonce}/{key}/{file}", get(serve))
            .route(
                "/health",
                get(move |headers: HeaderMap| async move {
                    if !headers
                        .get(header::HOST)
                        .is_some_and(|host| host == addr.to_string().as_str())
                    {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    ([(header::CACHE_CONTROL, "no-store")], marker.to_string()).into_response()
                }),
            )
            .with_state(Arc::downgrade(core));
        let task = tokio::spawn(async move {
            let _ = axum::serve(socket, router).await;
        });
        let current = server.insert(Server { addr, marker, task });
        if port != 0 && !current.healthy().await {
            return Err(UNAVAILABLE.into());
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const RECOVER: &str = "mediaCache:recoverGateway";

    #[tokio::test]
    async fn probe_reads_a_split_marker_without_waiting_for_server_close() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let marker = Uuid::new_v4();
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let expected = format!("GET /health HTTP/1.1\r\nHost: {addr}\r\n\r\n");
            let mut request = vec![0; expected.len()];
            socket.read_exact(&mut request).await.unwrap();
            assert_eq!(request, expected.as_bytes());
            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: 36\r\n\r\n{marker}");
            let (first, last) = response.as_bytes().split_at(response.len() - 5);
            socket.write_all(first).await.unwrap();
            tokio::task::yield_now().await;
            socket.write_all(last).await.unwrap();
            let _ = socket.read(&mut request).await;
        });
        let server = Server { addr, marker, task };
        assert!(server.healthy().await);
    }

    async fn stop(core: &Core) -> SocketAddr {
        let mut lock = core.media.server.lock().await;
        let old = lock.as_mut().unwrap();
        old.task.abort();
        let _ = (&mut old.task).await;
        old.addr
    }

    #[tokio::test]
    async fn recovery_preserves_handles_and_cached_audio_and_retries_a_busy_port() {
        let dir = tempdir().unwrap();
        let core = Core::open(dir.path().to_owned()).unwrap();
        core.start_media().await.unwrap();
        let check = || core.dispatch(RECOVER, Value::Null);
        assert_eq!(check().await.unwrap(), json!({"restarted":false}));

        let origin = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", origin.local_addr().unwrap());
        let upstream = tokio::spawn(async move {
            let app = Router::new()
                .route("/song", get(|| async { "12345678" }))
                .route("/cover", get(|| async { "cover" }));
            axum::serve(origin, app).await.unwrap();
        });
        let song = core.remote_url(&format!("{base}/song"), None, "test", true);
        let cover = core.remote_url(&format!("{base}/cover"), None, "test", false);
        let client = reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(0)
            .timeout(Duration::from_secs(4))
            .build()
            .unwrap();
        let body = |url: &str| {
            let request = client.get(url);
            async move { request.send().await.unwrap().bytes().await.unwrap() }
        };
        assert_eq!(body(&song).await, "12345678");

        let addr = stop(&core).await;
        let other = TcpListener::bind(addr).await.unwrap();
        assert_eq!(check().await.unwrap_err(), UNAVAILABLE);
        drop(other);
        let (a, b) = tokio::join!(check(), check());
        assert_ne!(
            a.unwrap()["restarted"].as_bool().unwrap(),
            b.unwrap()["restarted"].as_bool().unwrap()
        );
        assert_eq!(body(&cover).await, "cover");
        let invalid = cover.replacen("/kuma/", "/kuma/invalid-", 1);
        assert_eq!(client.get(invalid).send().await.unwrap().status(), 404);
        upstream.abort();
        let _ = upstream.await;
        let range = client
            .get(&song)
            .header(header::RANGE, "bytes=2-4")
            .send()
            .await
            .unwrap();
        assert_eq!(range.status(), 206);
        assert_eq!(range.bytes().await.unwrap(), "345");
    }

    #[tokio::test]
    async fn recovery_detects_a_live_but_unresponsive_accept_task() {
        let dir = tempdir().unwrap();
        let core = Core::open(dir.path().to_owned()).unwrap();
        core.start_media().await.unwrap();
        let addr = stop(&core).await;
        let wedged = TcpListener::bind(addr).await.unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        core.media.server.lock().await.as_mut().unwrap().task = tokio::spawn(async move {
            let (mut socket, _) = wedged.accept().await.unwrap();
            let mut line = String::new();
            use tokio::io::{AsyncBufReadExt, BufReader};
            BufReader::new(&mut socket)
                .read_line(&mut line)
                .await
                .unwrap();
            tx.send(line).unwrap();
            std::future::pending::<()>().await;
        });
        let result = timeout(Duration::from_secs(4), core.dispatch(RECOVER, Value::Null))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({"restarted":true}));
        assert_eq!(rx.await.unwrap(), "GET /health HTTP/1.1\r\n");
        assert_eq!(
            core.dispatch(RECOVER, Value::Null).await.unwrap()["restarted"],
            false
        );
    }
}

//! Transport selection never changes the logical source, grants, or cache keys.
//! A route consists only of addresses already verified for this service.
use crate::{kikoeru, services, Core};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use url::{Host, Url};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Kind {
    Comic,
    Nas,
    Kikoeru,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    #[default]
    Auto,
    Primary,
    Alternate,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Preference {
    pub mode: Mode,
    pub alternate: String,
}

pub(crate) const CHANGED: &str = "连接或账号已更改，请重新打开线路设置。";

/// Cleartext credentials require a literal IP. Route preference below also
/// recognizes local names, but a name alone cannot guarantee a private IP.
pub(crate) fn private_http_ip(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => {
            ip.is_private() || ip.is_loopback() || matches!(ip.octets(), [100, 64..=127, ..])
        }
        Some(Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        _ => false,
    }
}

pub(crate) fn local(base: &str) -> bool {
    let Ok(url) = Url::parse(base) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    let v4 = |ip: std::net::Ipv4Addr| ip.is_private() || ip.is_link_local() || ip.is_loopback();
    match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => v4(ip),
        Ok(IpAddr::V6(ip)) => ip.to_ipv4_mapped().map(v4).unwrap_or_else(|| {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }),
        Err(_) => {
            !host.contains('.')
                || [".local", ".lan", ".home.arpa", ".localhost"]
                    .iter()
                    .any(|suffix| host.ends_with(suffix))
        }
    }
}

// Do not guess between multiple libraries. A saved explicit preference (even
// an empty one) takes precedence over migrating a unique LAN/WAN pair.
pub(crate) fn inferred(primary: &str, urls: impl Iterator<Item = String>) -> Preference {
    let mut matches = urls.filter(|s| local(s) != local(primary));
    match (matches.next(), matches.next()) {
        (Some(alternate), None) => Preference {
            alternate,
            mode: Mode::Auto,
        },
        _ => Preference::default(),
    }
}

#[derive(PartialEq, Eq)]
struct Key {
    scope: String,
    primary: String,
    preference: Preference,
}

#[derive(Default)]
struct Health {
    lan: tokio::sync::Mutex<Option<(Instant, bool)>>,
    active: Mutex<Option<String>>,
}

#[derive(Default)]
pub(crate) struct State(Mutex<HashMap<Kind, Slot>>);

struct Slot {
    plan: Arc<Plan>,
    grant_epoch: u64,
}

pub(crate) struct Plan {
    key: Key,
    kind: Kind,
    health: Health,
}

impl Core {
    /// Native callbacks can invalidate probes even with a suspended WebView.
    pub fn network_changed(&self) {
        self.routes
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.emit("routes:changed", Value::Null);
    }

    // Reuse the last verified choice across a grid of covers and successive
    // media blocks. This does not grant access to any URL. The gateway still
    // authorizes each read, including each fallback attempt.
    pub(crate) fn kikoeru_route(&self, scope: &str) -> Option<Arc<Plan>> {
        let slots = self.routes.0.lock().ok()?;
        let slot = slots.get(&Kind::Kikoeru)?;
        (slot.grant_epoch == self.kikoeru.grant_epoch() && slot.plan.key.scope == scope)
            .then(|| slot.plan.clone())
    }

    pub(crate) fn route(
        &self,
        kind: Kind,
        scope: String,
        primary: &str,
        preference: Preference,
    ) -> Arc<Plan> {
        let key = Key {
            scope,
            primary: primary.to_owned(),
            preference,
        };
        let mut slots = self.routes.0.lock().unwrap_or_else(|e| e.into_inner());
        let grant_epoch = self.kikoeru.grant_epoch();
        if let Some(slot) = slots.get_mut(&kind).filter(|slot| slot.plan.key == key) {
            slot.grant_epoch = grant_epoch;
            return slot.plan.clone();
        }
        let plan = Arc::new(Plan {
            key,
            kind,
            health: Health::default(),
        });
        slots.insert(
            kind,
            Slot {
                plan: plan.clone(),
                grant_epoch,
            },
        );
        plan
    }
}

impl Plan {
    pub(crate) fn primary(&self) -> &str {
        &self.key.primary
    }

    pub(crate) fn automatic(&self) -> bool {
        self.key.preference.mode == Mode::Auto && !self.key.preference.alternate.is_empty()
    }

    pub(crate) fn status(&self, choices: Vec<String>) -> Value {
        let active = self.health.active.lock().unwrap_or_else(|e| e.into_inner());
        json!({"primary":self.primary(), "alternate":self.key.preference.alternate,
            "mode":self.key.preference.mode, "choices":choices, "active":*active,
            "local":active.as_deref().is_some_and(local)})
    }

    fn ranked(&self) -> (&str, &str) {
        let primary = self.primary();
        let alternate = self.key.preference.alternate.as_str();
        if !local(primary) && local(alternate) {
            (alternate, primary)
        } else {
            (primary, alternate)
        }
    }

    async fn order<'a>(&'a self, core: &Core) -> (&'a str, Option<&'a str>) {
        let primary = self.primary();
        let alternate = self.key.preference.alternate.as_str();
        if alternate.is_empty() || self.key.preference.mode == Mode::Primary {
            return (primary, None);
        }
        if self.key.preference.mode == Mode::Alternate {
            return (alternate, None);
        }
        let (first, second) = self.ranked();
        // Share one short, unauthenticated probe across the whole cover grid.
        // Avoid sending a key to an unrelated web page on another Wi-Fi network.
        let mut cached = self.health.lan.lock().await;
        let reachable = match *cached {
            Some((at, ok)) if at.elapsed() < Duration::from_secs(if ok { 30 } else { 10 }) => ok,
            _ => {
                let ok = !local(first) || probe(core, self.kind, first).await;
                *cached = Some((Instant::now(), ok));
                ok
            }
        };
        if reachable {
            (first, Some(second))
        } else {
            (second, None)
        }
    }

    fn publish(&self, core: &Core, url: &str) {
        let mut last = self.health.active.lock().unwrap_or_else(|e| e.into_inner());
        if last.as_deref() == Some(url) {
            return;
        }
        *last = Some(url.to_owned());
        drop(last);
        core.emit("routes:changed", json!(self.kind));
    }

    pub(crate) async fn failed(&self, core: &Core, base: &str) {
        let was_active = {
            let mut active = self.health.active.lock().unwrap_or_else(|e| e.into_inner());
            let current = active.as_deref() == Some(base);
            if current {
                *active = None;
            }
            current
        };
        if self.automatic() {
            if base == self.ranked().0 {
                *self.health.lan.lock().await = Some((Instant::now(), false));
            } else if was_active {
                // Losing an established remote route can be the first sign
                // of returning home, before a device event reaches us.
                *self.health.lan.lock().await = None;
            }
        }
        if was_active {
            core.emit("routes:changed", json!(self.kind));
        }
    }

    // Only idempotent reads get a second attempt. Time-limit the first
    // attempt when another route exists, never the subsequent media body.
    pub(crate) async fn run<'a, T, E, F: std::future::Future<Output = Result<T, E>> + Send>(
        &'a self,
        core: &Core,
        replay: bool,
        call: impl Fn(&'a str) -> F,
        transient: impl Fn(&Result<T, E>) -> bool,
    ) -> Result<T, E> {
        let (first, second) = self.order(core).await;
        let last = if let Some(next) = second.filter(|_| replay) {
            match tokio::time::timeout(Duration::from_secs(4), call(first)).await {
                Ok(result) if !transient(&result) => {
                    if result.is_ok() {
                        self.publish(core, first);
                    }
                    return result;
                }
                _ => self.failed(core, first).await,
            }
            next
        } else {
            first
        };
        let result = call(last).await;
        if !transient(&result) {
            if result.is_ok() {
                self.publish(core, last);
            }
            return result;
        }
        self.failed(core, last).await;
        if !replay || !self.automatic() || second.is_some() {
            return result;
        }

        // A failed WAN read can invalidate a negative LAN probe. Retry only
        // on a different, newly reachable address, never a third time.
        let (retry, _) = self.order(core).await;
        if retry == last {
            return result;
        }
        let result = call(retry).await;
        if transient(&result) {
            self.failed(core, retry).await;
        } else if result.is_ok() {
            self.publish(core, retry);
        }
        result
    }
}

async fn probe_body(mut res: reqwest::Response, limit: usize) -> Option<Vec<u8>> {
    let mut data = Vec::new();
    while let Some(part) = res.chunk().await.ok()? {
        if data.len() + part.len() > limit {
            return None;
        }
        data.extend_from_slice(&part);
    }
    Some(data)
}

async fn probe(core: &Core, kind: Kind, base: &str) -> bool {
    let check = async {
        let get = |path: &str| {
            core.http
                .get(format!("{base}{path}"))
                .header("Cache-Control", "no-store")
                .send()
        };
        if kind == Kind::Kikoeru {
            let mut res = get("/api/health").await.ok()?;
            let legacy = matches!(res.status().as_u16(), 404 | 405);
            if legacy {
                res = get("/api/version").await.ok()?;
            }
            if res
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(';').next())
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
            {
                // Kikoeru's Express health endpoint can label the literal OK as HTML.
                // Never accept a login page or pass credentials to a captive portal.
                if legacy || !res.status().is_success() {
                    return None;
                }
                let body = probe_body(res, 64).await?;
                return body.trim_ascii().eq_ignore_ascii_case(b"OK").then_some(());
            }
            return (res.status().is_success() || matches!(res.status().as_u16(), 401 | 403))
                .then_some(());
        }
        let res = get("/health").await.ok()?;
        if !res.status().is_success() {
            return None;
        }
        let data = probe_body(res, 4096).await?;
        (serde_json::from_slice::<Value>(&data).ok()?["ok"] == true).then_some(())
    };
    matches!(
        tokio::time::timeout(Duration::from_millis(900), check).await,
        Ok(Some(()))
    )
}

pub(crate) async fn dispatch(
    core: &Arc<Core>,
    channel: &str,
    input: Value,
) -> Result<Value, String> {
    let kind: Kind = serde_json::from_value(input["service"].clone()).map_err(|_| "未知服务。")?;
    let change = match channel {
        "routes:get" | "routes:check" => None,
        "routes:save" => Some(
            serde_json::from_value::<Preference>(input.clone()).map_err(|_| "线路设置无效。")?,
        ),
        _ => return Err("不支持的线路操作。".into()),
    };
    if change
        .as_ref()
        .is_some_and(|pref| pref.mode == Mode::Alternate && pref.alternate.trim().is_empty())
    {
        return Err("请先填写备用地址。".into());
    }
    let check = channel == "routes:check";
    if check {
        core.routes
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&kind);
    }
    match kind {
        Kind::Kikoeru => kikoeru::routes(core, input, change, check).await,
        _ => services::routes(core, kind, input, change, check).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_subnets_and_local_names_beat_remote_proxies_but_vpn_addresses_do_not() {
        for base in [
            "http://192.168.1.2:8080",
            "https://nas.local./k",
            "http://172.25.0.9",
            "https://nas.lan",
            "http://nas",
            "http://[fd00::23]",
            "http://[::ffff:10.0.0.2]",
        ] {
            assert!(local(base), "{base}");
        }
        for base in [
            "https://remote.test",
            "http://100.70.1.2:8092",
            "http://172.32.0.9",
            "https://nas.local.example",
        ] {
            assert!(!local(base), "{base}");
        }
    }

    #[tokio::test]
    async fn auto_rechecks_a_failed_lan_after_cooldown_without_a_native_signal() {
        use axum::{routing::get, Json, Router};
        use std::sync::atomic::{AtomicBool, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local = format!("http://{}", listener.local_addr().unwrap());
        let online = Arc::new(AtomicBool::new(false));
        let state = online.clone();
        let app = Router::new().route(
            "/health",
            get(move || {
                let ok = state.load(Ordering::SeqCst);
                async move { Json(json!({"ok":ok})) }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let wan = "https://remote.test";
        let plan = core.route(
            Kind::Comic,
            "test".into(),
            wan,
            Preference {
                alternate: local.clone(),
                mode: Mode::Auto,
            },
        );
        assert_eq!(plan.order(&core).await, (wan, None));
        online.store(true, Ordering::SeqCst);
        assert_eq!(plan.order(&core).await, (wan, None));
        *plan.health.lan.lock().await = Some((Instant::now() - Duration::from_secs(11), false));
        assert_eq!(plan.order(&core).await, (local.as_str(), Some(wan)));
        plan.failed(&core, &local).await;
        plan.publish(&core, wan);
        let recovered = plan
            .run(
                &core,
                true,
                |base| std::future::ready(if base == wan { Err(()) } else { Ok(base) }),
                Result::is_err,
            )
            .await;
        assert_eq!(recovered, Ok(local.as_str()));
        let forced = core.route(
            Kind::Comic,
            "test".into(),
            wan,
            Preference {
                alternate: local.clone(),
                mode: Mode::Alternate,
            },
        );
        assert_eq!(forced.order(&core).await, (local.as_str(), None));
        server.abort();
    }
}

//! Filesystem roots are rechecked independently of listing cached cards.
//! SMB discovery and opening are isolated from the portable SQLite index.
use super::*;
use std::collections::HashMap;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::time::Instant;
use tokio::{sync::Mutex as AsyncMutex, task::JoinHandle, time::timeout};

#[derive(Default)]
pub(super) struct State {
    roots: Mutex<HashMap<u64, Arc<AsyncMutex<Retry>>>>,
    #[cfg(target_os = "macos")]
    volumes: smb::Discovery,
}

#[derive(Default)]
struct Retry {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    failures: u32,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    last: Option<Instant>,
}

pub(super) fn refresh(core: &Arc<Core>) -> JoinHandle<()> {
    let core = core.clone();
    tokio::spawn(async move {
        let list = match with_catalog(&core, |_, db| roots::list(db, None)).await {
            Ok(list) => list,
            Err(_) => return,
        };
        futures_util::future::join_all(list.into_iter().filter(|r| r["status"] != "removed").map(
            |root| {
                let core = core.clone();
                async move {
                    let Some(id) = root["id"].as_u64() else {
                        return;
                    };
                    if root["type"] == "kikoeru" || root["type"] == "remote" {
                        let Some(path) = root["path"].as_str() else {
                            return;
                        };
                        let endpoint = if root["type"] == "kikoeru" {
                            "/api/health"
                        } else {
                            "/health"
                        };
                        let probe = |base: &str| {
                            core.http
                                .get(format!("{base}{endpoint}"))
                                .timeout(Duration::from_millis(1500))
                                .send()
                        };
                        let plan = if root["type"] == "kikoeru" {
                            crate::kikoeru::route_for(&core, path).await.ok().flatten()
                        } else {
                            None
                        };
                        let response = match plan {
                            Some(plan) => {
                                plan.run(&core, true, probe, |res| {
                                    res.as_ref().map_or(true, |r| r.status().is_server_error())
                                })
                                .await
                            }
                            None => probe(path).await,
                        };
                        let reason = match response {
                            Ok(r) if r.status().is_success() => None,
                            Ok(r) => Some(format!("HTTP {}", r.status().as_u16())),
                            Err(_) => Some("远程服务不可达".into()),
                        };
                        let path = path.to_owned();
                        let _ = with_catalog(&core, move |_, db| {
                            if matches!(roots::by_id(db,id),Ok(r) if r["path"]==path) {
                                mark_remote(db, id, reason.as_deref())?;
                            }
                            Ok(())
                        })
                        .await;
                    } else {
                        let _ = reconnect(&core, &json!({"rootId":id})).await;
                    }
                }
            },
        ))
        .await;
    })
}

async fn available(path: &Path) -> bool {
    matches!(timeout(Duration::from_millis(750),tokio::fs::symlink_metadata(path)).await,Ok(Ok(meta)) if meta.is_dir())
}

pub(super) async fn reconnect(core: &Arc<Core>, p: &Value) -> Fallible<Value> {
    let id = index(&p["rootId"])?;
    #[cfg(target_os = "macos")]
    let requested = Instant::now();
    let slot = lock(&core.scan.network.roots)?
        .entry(id)
        .or_default()
        .clone();
    let guard = slot.lock().await;
    #[cfg(target_os = "macos")]
    let forced = p["force"] == true || p.get("mountUrl").is_some();
    #[cfg(target_os = "macos")]
    let requested = if forced { Instant::now() } else { requested };
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let mut retry = guard;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _guard = guard;
    let (raw, mut mount_url, mount_path) = with_catalog(core, move |_, db| {
        db.query_row(
            "SELECT path,mount_url,mount_path FROM library_roots
            WHERE id=? AND type IN ('local','dlsite') AND status!='removed'",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| "本地来源不存在或已移除。".into())
    })
    .await?;
    let path = Path::new(&raw);
    let next = path.to_owned();
    let connected = available(path).await;
    let configure = false;
    let message = if connected {
        "资料库目录可用。"
    } else {
        "资料库目录当前不可达，已继续保留原有索引。"
    };
    #[cfg(target_os = "macos")]
    let (mut next, mut configure, mut mount_path) = (next, configure, mount_path);
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let (mut connected, mut message) = (connected, message);
    if let Some(value) = p.get("mountUrl") {
        let url = smb::normalize(required(value, 2048)?)?;
        if !cfg!(target_os = "macos")
            || !path.starts_with("/Volumes")
            || path == Path::new("/Volumes")
        {
            return Err("此目录不使用 macOS 共享挂载。".into());
        }
        mount_url = Some(url);
    } else {
        // Never pass an unchecked saved value to open(1) or back to the dialog.
        mount_url = mount_url
            .as_deref()
            .and_then(|url| smb::normalize(url).ok());
    }
    #[cfg(target_os = "macos")]
    if path.starts_with("/Volumes") && path != Path::new("/Volumes") {
        let discovery = &core.scan.network.volumes;
        let volumes = discovery.since(requested, forced).await;
        if mount_url.is_none() {
            if let Some((mount, url)) = volumes
                .iter()
                .filter(|(mount, _)| path.starts_with(mount))
                .max_by_key(|(p, _)| p.as_os_str().len())
            {
                mount_url = Some(url.clone());
                mount_path = mount.to_str().map(str::to_owned);
            }
        }
        if let Some(url) = mount_url.as_deref() {
            let base = match &mount_path {
                Some(mount) => PathBuf::from(mount),
                None => path
                    .ancestors()
                    .find(|p| p.parent() == Some(Path::new("/Volumes")))
                    .ok_or("挂载点无效。")?
                    .to_owned(),
            };
            let sub = path.strip_prefix(&base)?;
            let cooldown =
                Duration::from_secs((30_u64 << retry.failures.saturating_sub(1).min(4)).min(300));
            let can_retry = forced || retry.last.is_none_or(|t| t.elapsed() > cooldown);
            let mut mounted = smb::choose(&volumes, url, &base, sub).await;
            if mounted.is_none() && can_retry && discovery.open(url).await {
                for _ in 0..14 {
                    let after_open = Instant::now();
                    discovery.wait().await;
                    let volumes = discovery.since(after_open, true).await;
                    mounted = smb::choose(&volumes, url, &base, sub).await;
                    if mounted.is_some() {
                        break;
                    }
                }
            }
            if let Some(mount) = mounted {
                next = if sub.as_os_str().is_empty() {
                    mount.clone()
                } else {
                    mount.join(sub)
                };
                mount_path = mount.to_str().map(str::to_owned);
                connected = true;
                message = "NAS 已连接。";
                *retry = Retry::default();
            } else {
                connected = false;
                if can_retry {
                    // A successful open(1) only means macOS accepted the request.
                    // A missing share after polling must still allow address edits.
                    configure = true;
                    retry.failures = retry.failures.saturating_add(1);
                    retry.last = Some(Instant::now());
                }
                message = "NAS 仍处于离线状态，请确认共享地址和系统凭据后重试。";
            }
        } else if !connected {
            configure = true;
            message = "首次自动连接需要确认一次 NAS 共享地址，密码仍由 macOS 钥匙串保管。";
        }
    }
    #[cfg(target_os = "windows")]
    if connected {
        *retry = Retry::default();
    } else if windows::network_path(&raw).await {
        let cooldown =
            Duration::from_secs((30_u64 << retry.failures.saturating_sub(1).min(4)).min(300));
        if p["force"] == true || retry.last.is_none_or(|t| t.elapsed() > cooldown) {
            connected = windows::probe(path).await;
            if connected {
                *retry = Retry::default();
                message = "NAS 已连接。";
            } else {
                retry.failures = retry.failures.saturating_add(1);
                retry.last = Some(Instant::now());
                message = "无法访问网络共享，请检查 Windows 网络凭据和资源管理器中的映射盘。";
            }
        } else {
            message = "NAS 离线，稍后将自动重试。";
        }
    }
    with_catalog(core, move |core, db| {
        let tx = db.unchecked_transaction()?;
        let current = roots::by_id(&tx, id)?;
        if current["path"] != raw || current["status"] == "removed" {
            return Err("资料库来源已变更，请刷新。".into());
        }
        let next = next.to_str().ok_or("路径编码无效。")?;
        roots::rebind(&tx, id, &raw, next, false)?;
        tx.execute(
            "UPDATE library_roots SET mount_url=?,mount_path=? WHERE id=?",
            params![mount_url, mount_path, id],
        )?;
        mark_remote(&tx, id, (!connected).then_some(message))?;
        tx.commit()?;
        if next != raw && core.setting("library.rootPath") == raw {
            core.set_setting("library.rootPath", &json!(next))?;
        }
        let root = roots::by_id(db,id)?;
        #[cfg(any(target_os = "ios", target_os = "android", test))]
        let root = {
            let mut root = root;
            imports::annotate(core, db, std::slice::from_mut(&mut root))?;
            root
        };
        Ok(
            json!({"connected":connected,"needsConfiguration":configure,"suggestedMountUrl":mount_url,
            "message":message,"root":root}),
        )
    }).await
}

mod smb {
    use super::*;
    use unicode_normalization::UnicodeNormalization;
    use url::Url;

    #[cfg(target_os = "macos")]
    type Volumes = Arc<[(PathBuf, String)]>;

    #[cfg(target_os = "macos")]
    #[derive(Default)]
    pub(super) struct Discovery {
        latest: AsyncMutex<Option<(Instant, Instant, Volumes)>>,
        #[cfg(test)]
        simulated: std::sync::OnceLock<Simulation>,
    }

    #[cfg(target_os = "macos")]
    impl Discovery {
        // Background requests can join an overlapping system-wide probe. For
        // forced checks and mount polls, only accept a probe started afterwards.
        // Keep path I/O, opening a share and the poll delay outside this lock.
        pub(super) async fn since(&self, requested: Instant, fresh: bool) -> Volumes {
            let mut latest = self.latest.lock().await;
            if let Some((started, finished, result)) = &*latest {
                let sampled = if fresh { started } else { finished };
                if *sampled >= requested {
                    return result.clone();
                }
            }
            let started = Instant::now();
            let result: Volumes = self.volumes().await.into();
            *latest = Some((started, Instant::now(), result.clone()));
            result
        }

        pub(super) async fn wait(&self) {
            #[cfg(test)]
            if self.simulated.get().is_some() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }

        async fn volumes(&self) -> Vec<(PathBuf, String)> {
            #[cfg(test)]
            if let Some(sim) = self.simulated.get() {
                *sim.probes.lock().unwrap() += 1;
                tokio::task::yield_now().await;
                return vec![];
            }
            volumes().await
        }

        pub(super) async fn open(&self, url: &str) -> bool {
            #[cfg(test)]
            if let Some(sim) = self.simulated.get() {
                sim.opens.lock().unwrap().push(url.to_string());
                return true;
            }
            let mut cmd = tokio::process::Command::new("/usr/bin/open");
            cmd.args(["-g", url]).kill_on_drop(true);
            matches!(timeout(Duration::from_secs(3),cmd.status()).await,Ok(Ok(status)) if status.success())
        }
    }

    fn normalized(value: &str) -> String {
        percent_encoding::percent_decode_str(value)
            .decode_utf8_lossy()
            .nfc()
            .collect::<String>()
            .to_lowercase()
    }

    pub(super) fn normalize(input: &str) -> Fallible<String> {
        let mut u = Url::parse(input.trim())?;
        if u.scheme() != "smb" || u.host_str().is_none() || u.password().is_some() {
            return Err("请使用不含密码的 smb://主机/共享名称。".into());
        }
        let share = normalized(u.path()).trim_matches('/').to_owned();
        if share.is_empty()
            || share.contains(['/', '\\', '\0'])
            || matches!(share.as_str(), "." | "..")
        {
            return Err("NAS 地址应填写到共享目录。".into());
        }
        if u.port() == Some(445) {
            let _ = u.set_port(None);
        }
        u.set_query(None);
        u.set_fragment(None);
        Ok(u.as_str().trim_end_matches('/').to_owned())
    }

    #[cfg(any(test, target_os = "macos"))]
    fn same(actual: &str, expected: &str) -> bool {
        let (Ok(a), Ok(b)) = (Url::parse(actual), Url::parse(expected)) else {
            return false;
        };
        let host = |u: &Url| normalized(u.host_str().unwrap_or_default().trim_end_matches('.'));
        host(&a) == host(&b)
            && a.port() == b.port()
            && normalized(a.path()) == normalized(b.path())
            && (b.username().is_empty() || normalized(b.username()) == normalized(a.username()))
    }

    #[cfg(target_os = "macos")]
    pub(super) async fn choose(
        volumes: &[(PathBuf, String)],
        url: &str,
        base: &Path,
        sub: &Path,
    ) -> Option<PathBuf> {
        let mut matches = vec![];
        for (mount, source) in volumes {
            if same(source, url) && available(&mount.join(sub)).await {
                if base == mount {
                    return Some(mount.clone());
                }
                matches.push(mount.clone());
            }
        }
        if matches.len() == 1 {
            matches.pop()
        } else {
            None
        }
    }

    #[cfg(target_os = "macos")]
    async fn volumes() -> Vec<(PathBuf, String)> {
        let mut command = tokio::process::Command::new("/usr/sbin/system_profiler");
        command
            .args(["SPNetworkVolumeDataType", "-json"])
            .kill_on_drop(true);
        let Ok(Ok(response)) = timeout(Duration::from_secs(1), command.output()).await else {
            return Vec::new();
        };
        let Ok(data) = serde_json::from_slice::<Value>(&response.stdout) else {
            return Vec::new();
        };
        data["SPNetworkVolumeDataType"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                if row["spnetworkvolume_fstypename"] != "smbfs" {
                    return None;
                }
                let mount = PathBuf::from(row["spnetworkvolume_fsmtnonname"].as_str()?);
                if !mount.starts_with("/Volumes") {
                    return None;
                }
                let source = row["spnetworkvolume_mntfromname"].as_str()?;
                if !source.starts_with("//") {
                    return None;
                }
                Some((mount, normalize(&format!("smb:{source}")).ok()?))
            })
            .collect()
    }

    #[cfg(all(test, target_os = "macos"))]
    #[derive(Default)]
    struct Simulation {
        probes: Mutex<usize>,
        opens: Mutex<Vec<String>>,
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn shares_a_probe_only_between_overlapping_checks() {
        let discovery = Discovery::default();
        let sim = discovery.simulated.get_or_init(Default::default);
        let start = Instant::now();
        let (a, b) = tokio::join!(biased; discovery.since(start, false), async {
            discovery.since(Instant::now(), false).await
        });
        assert!(Arc::ptr_eq(&a, &b));
        assert_eq!(*sim.probes.lock().unwrap(), 1);
        let next = discovery.since(Instant::now(), false).await;
        assert!(!Arc::ptr_eq(&a, &next));
        assert_eq!(*sim.probes.lock().unwrap(), 2);
        let (background, forced) = tokio::join!(biased; discovery.since(Instant::now(), false), async {
            discovery.since(Instant::now(), true).await
        });
        assert!(!Arc::ptr_eq(&background, &forced));
        assert_eq!(*sim.probes.lock().unwrap(), 4);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn accepted_but_timed_out_mount_can_be_corrected_and_retried() {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(tmp.path().into()).unwrap();
        let sim = core
            .scan
            .network
            .volumes
            .simulated
            .get_or_init(Default::default);
        let path = format!("/Volumes/{}/album", uuid::Uuid::new_v4());
        let id = roots::register_local(&core.db.lock().unwrap(), &path, "local", 1).unwrap();
        let request = json!({"rootId":id, "force":true, "mountUrl":"smb://nas/old?token=ignored"});
        let failure = reconnect(&core, &request).await.unwrap();
        assert_eq!(failure["connected"], false);
        assert_eq!(failure["needsConfiguration"], true);
        assert_eq!(failure["suggestedMountUrl"], "smb://nas/old");
        assert_eq!(failure["root"]["path"], path);
        assert_eq!(*sim.probes.lock().unwrap(), 15);
        reconnect(&core, &json!({"rootId":id})).await.unwrap();
        assert_eq!(sim.opens.lock().unwrap().len(), 1);
        let retry = reconnect(&core, &json!({"rootId":id,"force":true}))
            .await
            .unwrap();
        assert_eq!(retry["needsConfiguration"], true);
        reconnect(&core, &json!({"rootId":id,"mountUrl":"smb://nas/new"}))
            .await
            .unwrap();
        assert_eq!(
            *sim.opens.lock().unwrap(),
            ["smb://nas/old", "smb://nas/old", "smb://nas/new"]
        );
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE library_roots SET mount_url='smb://user:secret@nas/share' WHERE id=?",
                [id],
            )
            .unwrap();
        let invalid = reconnect(&core, &json!({"rootId":id,"force":true}))
            .await
            .unwrap();
        assert_eq!(invalid["needsConfiguration"], true);
        assert!(invalid["suggestedMountUrl"].is_null());
        assert_eq!(sim.opens.lock().unwrap().len(), 3);
    }

    #[test]
    fn smb_addresses_require_a_single_share_and_never_accept_passwords() {
        assert!(normalize("smb://user:secret@nas/share").is_err());
        assert!(normalize("smb://nas/data/music").is_err());
        assert!(normalize("https://nas/share").is_err());
        assert!(same(
            &normalize("smb://user@NAS.:445/SHARE/").unwrap(),
            "smb://nas/share"
        ));
        assert!(!same("smb://user@nas/share", "smb://guest@nas/share"));
    }
}

#[cfg(any(test, target_os = "windows"))]
mod windows {
    #[cfg(target_os = "windows")]
    use super::*;

    fn unc(path: &str) -> bool {
        path.strip_prefix(r"\\")
            .is_some_and(|s| s.split('\\').take(2).filter(|v| !v.is_empty()).count() == 2)
    }

    fn mapped(path: &str, output: &str) -> bool {
        let Some(drive) = path
            .get(..2)
            .filter(|d| d.ends_with(':') && d.as_bytes()[0].is_ascii_alphabetic())
        else {
            return false;
        };
        output.lines().any(|line| {
            let mut parts = line.split_whitespace();
            while let Some(field) = parts.next() {
                if field.eq_ignore_ascii_case(drive) {
                    return parts.next().is_some_and(unc);
                }
            }
            false
        })
    }

    #[cfg(target_os = "windows")]
    pub(super) async fn network_path(path: &str) -> bool {
        if unc(path) {
            return true;
        }
        let Some(root) = std::env::var_os("SystemRoot") else {
            return false;
        };
        let mut command =
            tokio::process::Command::new(PathBuf::from(root).join(r"System32\net.exe"));
        command
            .arg("use")
            .creation_flags(0x08000000)
            .kill_on_drop(true);
        let Ok(Ok(out)) = timeout(Duration::from_secs(2), command.output()).await else {
            return false;
        };
        mapped(path, &String::from_utf8_lossy(&out.stdout))
    }

    #[cfg(target_os = "windows")]
    pub(super) async fn probe(path: &Path) -> bool {
        // UNC access triggers the redirector's lazy reconnect with credentials
        // already managed by Windows. Never supply passwords on a command line.
        timeout(Duration::from_secs(15), async {
            for _ in 0..20 {
                if available(path).await {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            false
        })
        .await
        .unwrap_or(false)
    }

    #[test]
    fn recognizes_unc_and_localized_net_use_output() {
        assert!(unc(r"\\NAS\share\work"));
        assert!(!unc(r"\\NAS"));
        assert!(mapped(
            r"E:\library",
            r"断开连接  e:   \\media\sound    Microsoft Windows Network"
        ));
        assert!(!mapped(r"D:\library", r"OK E: \\media\sound"));
    }
}

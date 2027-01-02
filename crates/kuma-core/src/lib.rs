//! Platform-independent player state. Hosts provide an app-private directory, a
//! secure key provider, a native directory grant and a sink for UI events.
use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use zeroize::Zeroizing;

mod diagnostics;
pub mod kikoeru;
pub mod library;
mod media;
pub mod playback;
mod playback_plan;
mod queue_history;
mod routes;
pub mod services;
mod shuffle;
mod subtitles;

type Listener = dyn Fn(&str, Value) + Send + Sync;
type SampleListener = dyn Fn(playback::PlaybackSample) + Send + Sync;
type KeySource = dyn Fn() -> Result<[u8; 32], String> + Send + Sync;

enum UnsealError {
    Unavailable(String),
    Invalid(&'static str),
}

pub struct Core {
    pub db: Mutex<Connection>,
    pub data_dir: PathBuf,
    pub http: reqwest::Client,
    pub(crate) scan: library::ScanState,
    offline: library::offline::State,
    pub(crate) kikoeru: kikoeru::State,
    pub(crate) services: services::State,
    routes: routes::State,
    store: Mutex<Connection>,
    playback_summary: Mutex<Option<library::playback::Summary>>,
    key: Mutex<Option<Zeroizing<[u8; 32]>>>,
    load_key: Box<KeySource>,
    media: media::Gateway,
    listener: OnceLock<Box<Listener>>,
    samples: OnceLock<Box<SampleListener>>,
}

fn connect(path: &Path) -> Result<Connection, String> {
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;")
        .map_err(|e| e.to_string())?;
    Ok(db)
}

impl Core {
    /// For disposable databases in integration tests. Production hosts use with_key_source.
    pub fn open(data_dir: PathBuf) -> Result<Arc<Self>, String> {
        Self::with_key_source(data_dir, || Ok(rand::random()))
    }

    pub fn with_key_source(
        data_dir: PathBuf,
        source: impl Fn() -> Result<[u8; 32], String> + Send + Sync + 'static,
    ) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
        let db = connect(&data_dir.join("library.sqlite"))?;
        let store = connect(&data_dir.join("preferences.sqlite"))?;
        store
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS vault(name TEXT PRIMARY KEY,value BLOB NOT NULL);",
            )
            .map_err(|e| e.to_string())?;
        library::init(&db)?;
        // A missing or unwritable artwork cache must not block startup.
        if library::repair_downloaded_covers(&db, &data_dir).is_err() {
            eprintln!("本地下载封面路径暂时无法更新。");
        }
        let kikoeru = kikoeru::init(&db)?;
        services::init(&db)?;
        diagnostics::init(&store)?;
        queue_history::init(&store)?;
        if queue_history::recover(&db, &store, None).is_err() {
            eprintln!("上次扫描的队列改名暂时无法恢复，下次扫描将重试。");
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(35))
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("KumaPlayer/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| e.to_string())?;
        let media = media::Gateway::new(&data_dir.join("media-cache"));
        let core = Arc::new(Core {
            db: Mutex::new(db),
            data_dir,
            http,
            scan: Default::default(),
            offline: Default::default(),
            kikoeru,
            services: Default::default(),
            routes: Default::default(),
            store: Mutex::new(store),
            playback_summary: Mutex::new(None),
            key: Mutex::new(None),
            load_key: Box::new(source),
            media,
            listener: OnceLock::new(),
            samples: OnceLock::new(),
        });
        media::sync_limit(&core, &core.setting(media::LIMIT));
        #[cfg(target_os = "ios")]
        if library::ios_imports::restore(&core).is_err() {
            // Leave the transaction untouched for a later launch. A local
            // indexing problem must not block access to the online library.
            eprintln!("本机导入目录暂时无法恢复。");
        }
        #[cfg(target_os = "ios")]
        if services::restore_local_comics(&core).is_err() {
            eprintln!("本地音声漫画目录暂时无法恢复。");
        }
        if library::offline::recover(&core).is_err() {
            eprintln!("离线下载的临时文件暂时无法清理。");
        }
        Ok(core)
    }

    /// Keep synchronous database, keychain and filesystem work off Tokio's
    /// network workers. Only move the local operation, never an HTTP future.
    async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Core) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let core = self.clone();
        tokio::task::spawn_blocking(move || work(&core))
            .await
            .map_err(|_| "本地操作未完成，请重试。".to_owned())?
    }
    pub fn events(&self, listener: impl Fn(&str, Value) + Send + Sync + 'static) {
        let _ = self.listener.set(Box::new(listener));
    }
    pub fn emit(&self, event: &str, data: Value) {
        if let Some(f) = self.listener.get() {
            f(event, data);
        }
    }
    pub fn playback_samples(
        &self,
        listener: impl Fn(playback::PlaybackSample) + Send + Sync + 'static,
    ) {
        let _ = self.samples.set(Box::new(listener));
    }
    pub fn emit_playback_sample(&self, sample: playback::PlaybackSample) {
        if let Some(send) = self.samples.get() {
            send(sample);
        } else if let Some(send) = self.listener.get() {
            send("audio:state", sample.into_value());
        }
    }
    pub fn setting(&self, key: &str) -> Value {
        self.store
            .lock()
            .ok()
            .and_then(|db| {
                db.query_row("SELECT value FROM preferences WHERE name=?1", [key], |r| {
                    r.get::<_, String>(0)
                })
                .ok()
            })
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null)
    }
    pub fn set_setting(&self, key: &str, value: &Value) -> Result<(), String> {
        let store = self.store.lock().map_err(|_| "设置不可用")?;
        store
            .execute(
                "INSERT OR REPLACE INTO preferences VALUES(?1,?2)",
                params![key, value.to_string()],
            )
            .map_err(|e| e.to_string())?;
        if key == media::LIMIT {
            media::sync_limit(self, value);
        }
        drop(store);
        self.services.invalidate_media(key);
        Ok(())
    }
    fn cipher(&self) -> Result<Aes256Gcm, String> {
        let mut key = self.key.lock().map_err(|_| "凭据存储不可用")?;
        let bytes = match key.as_mut() {
            Some(cached) => cached,
            None => key.insert(Zeroizing::new((self.load_key)()?)),
        };
        Ok(Aes256Gcm::new((&**bytes).into()))
    }
    pub fn seal(&self, key: &str, value: &str) -> Result<Vec<u8>, String> {
        let mut nonce = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        let ciphertext = self
            .cipher()?
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: value.as_bytes(),
                    aad: key.as_bytes(),
                },
            )
            .map_err(|_| "无法保护登录凭据")?;
        let mut result = nonce.to_vec();
        result.extend(ciphertext);
        Ok(result)
    }
    pub fn unseal(&self, key: &str, value: &[u8]) -> Result<String, String> {
        self.try_unseal(key, value).map_err(|error| match error {
            UnsealError::Unavailable(message) => message,
            UnsealError::Invalid(message) => message.into(),
        })
    }
    fn try_unseal(&self, key: &str, value: &[u8]) -> Result<String, UnsealError> {
        if value.len() < 28 {
            return Err(UnsealError::Invalid("凭据损坏，请重新登录。"));
        }
        let (nonce, ciphertext) = value.split_at(12);
        let decoded = self
            .cipher()
            .map_err(UnsealError::Unavailable)?
            .decrypt(
                Nonce::from_slice(nonce),
                Payload {
                    msg: ciphertext,
                    aad: key.as_bytes(),
                },
            )
            .map_err(|_| UnsealError::Invalid("无法解密登录凭据，请重新登录。"))?;
        String::from_utf8(decoded).map_err(|_| UnsealError::Invalid("登录凭据格式无效。"))
    }
    // Explicit recovery must not seal replacement data with a stale cached key.
    // Compare without rotating the key used by this instance or other services.
    fn vault_key_is_current(&self) -> bool {
        let Ok(fresh) = (self.load_key)().map(Zeroizing::new) else {
            return false;
        };
        self.key
            .lock()
            .is_ok_and(|cached| cached.as_ref() == Some(&fresh))
    }
    /// Check for a stored entry without fetching its ciphertext or unlocking the vault.
    pub fn has_secret(&self, key: &str) -> Result<bool, String> {
        self.store
            .lock()
            .map_err(|_| "凭据存储不可用")?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM vault WHERE name=?1 AND length(value)>0)",
                [key],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())
    }
    pub fn secret(&self, key: &str) -> Result<Option<String>, String> {
        let val = self
            .store
            .lock()
            .map_err(|_| "凭据存储不可用")?
            .query_row("SELECT value FROM vault WHERE name=?1", [key], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        val.map(|v| self.unseal(key, &v)).transpose()
    }
    pub fn set_secret(&self, key: &str, value: &str) -> Result<(), String> {
        let sealed = self.seal(key, value)?;
        self.store
            .lock()
            .map_err(|_| "凭据存储不可用")?
            .execute(
                "INSERT OR REPLACE INTO vault VALUES(?1,?2)",
                params![key, sealed],
            )
            .map_err(|e| e.to_string())?;
        self.services.invalidate_media(key);
        Ok(())
    }
    pub fn remove_secret(&self, key: &str) -> Result<(), String> {
        self.store
            .lock()
            .map_err(|_| "凭据存储不可用")?
            .execute("DELETE FROM vault WHERE name=?", [key])
            .map_err(|e| e.to_string())?;
        self.services.invalidate_media(key);
        Ok(())
    }
    pub async fn start_media(self: &Arc<Self>) -> Result<(), String> {
        self.media.start(self).await
    }
    pub fn local_url(&self, path: &Path) -> String {
        self.media.local(path)
    }
    pub fn remote_url(&self, url: &str, token: Option<&str>, scope: &str, cache: bool) -> String {
        self.media.remote(url, token, scope, cache)
    }
    pub fn durable_url(&self, url: &str) -> Option<String> {
        self.media.original(url, self)
    }
    pub async fn dispatch(
        self: &Arc<Self>,
        channel: &str,
        payload: Value,
    ) -> Result<Value, String> {
        match channel.split(':').next().unwrap_or("") {
            "diagnostics" => self.diagnostics(channel, &payload),
            "playback" if channel == "playback:queueHistory" => {
                queue_history::dispatch(self, payload).await
            }
            "playback" if channel == "playback:plan" => playback_plan::plan(payload),
            "playback" if channel == "playback:shuffle" => shuffle::shuffle(payload).await,
            "library" | "favorite" | "collection" | "playback" => {
                let id = payload.as_str().map(str::to_owned);
                let mut value = library::dispatch(self, channel, payload).await?;
                if !matches!(
                    channel,
                    "library:workFiles" | "library:listWorks" | "favorite:list"
                ) {
                    return Ok(value);
                }
                let detail = channel == "library:workFiles";
                let favorites = channel == "favorite:list";
                self.blocking(move |core| {
                    if detail {
                        media::remap_images(core, &mut value, id.as_deref());
                    }
                    if let Some(rows) = value.as_array_mut() {
                        for row in rows {
                            let entry = if favorites { &mut row["remote"] } else { row };
                            if entry["sourceType"] == "kikoeru" {
                                // ASMR favorites use a cross-mirror key; the grant belongs to the saved work.
                                let id = entry["id"].as_str().map(str::to_owned);
                                media::remap_images(core, entry, id.as_deref())
                            }
                        }
                    }
                    Ok(value)
                })
                .await
            }
            "kikoeru" | "asmrPlaylists" => kikoeru::dispatch(self, channel, payload).await,
            "routes" => routes::dispatch(self, channel, payload).await,
            "nasDownload" | "voiceComic" => services::dispatch(self, channel, payload).await,
            "mediaCache" => self.media.dispatch(self, channel, payload).await,
            "subtitle" if channel == "subtitle:parse" => subtitles::load(self, &payload).await,
            "settings" => self.preferences(channel, &payload),
            _ => Err("不支持的播放器操作。".into()),
        }
    }
    fn preferences(&self, channel: &str, payload: &Value) -> Result<Value, String> {
        let key = if channel == "settings:get" {
            payload
        } else {
            &payload["key"]
        }
        .as_str()
        .ok_or("设置名无效。")?;
        let flag = matches!(
            key,
            "app.closeToTray"
                | "voiceComic.enabled"
                | "voiceComic.localOnlineMetadata"
                | "asmr.autoSelectLowestLatency"
        );
        if channel == "settings:get"
            && (flag || matches!(key, "app.appearance" | "library.rootPath"))
        {
            return Ok(self.setting(key));
        }
        let v = &payload["value"];
        if channel == "settings:update"
            && ((flag && v.is_boolean())
                || (key == "app.appearance"
                    && matches!(v.as_str(), Some("light" | "dark" | "system"))))
        {
            self.set_setting(key, v)?;
            return Ok(json!({"ok":true}));
        }
        Err("不受支持的设置或设置值。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appearance_survives_restart_and_invalid_updates() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let key = "app.appearance";
        for value in ["system", "light", "dark"] {
            core.preferences("settings:update", &json!({"key":key, "value":value}))
                .unwrap();
            assert_eq!(
                core.preferences("settings:get", &json!(key)).unwrap(),
                value
            );
        }
        for invalid in [json!("invalid"), json!(true), Value::Null] {
            assert!(core
                .preferences("settings:update", &json!({"key":key, "value":invalid}))
                .is_err());
        }
        drop(core);
        let reopened = Core::open(dir.path().into()).unwrap();
        assert_eq!(
            reopened.preferences("settings:get", &json!(key)).unwrap(),
            "dark"
        );
    }

    #[test]
    fn private_storage_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Core::with_key_source(dir.path().into(), || Ok([29; 32])).unwrap();
        let c = open();
        c.store
            .lock()
            .unwrap()
            .execute("INSERT INTO vault VALUES('a', X'')", [])
            .unwrap();
        assert!(!c.has_secret("a").unwrap());
        c.set_secret("a", "test-only credential").unwrap();
        assert!(c.has_secret("a").unwrap());
        assert!(!c.has_secret("b").unwrap());
        let encoded = c.seal("a", "sample").unwrap();
        assert!(c.unseal("b", &encoded).is_err());
        assert!(c.preferences("settings:get", &json!("a")).is_err());
        drop(c);
        assert_eq!(
            open().secret("a").unwrap().as_deref(),
            Some("test-only credential")
        );
    }
}

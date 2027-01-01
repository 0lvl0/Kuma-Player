//! Number178 Kikoeru synchronization. Keep privileged responses and the
//! credentials for each route on the Rust side of the player.
use super::*;

mod socket;
#[cfg(test)]
mod tests;

const INCOMPATIBLE: &str = "Kikoeru 原生同步接口不可用，请检查服务器版本或改用独立下载服务。";
const ACCESS: &str = "未获得 Kikoeru 同步权限。启用用户验证时，请用 admin 账号连接自建库。";

#[derive(Clone)]
pub(crate) struct Client {
    core: Arc<Core>,
    root: Root,
}

pub(crate) async fn connect(core: &Arc<Core>, root_id: u64) -> Result<Client, String> {
    let root = core
        .blocking(move |core| {
            inventory_scopes(&*database(core)?)?
                .0
                .into_iter()
                .find(|r| {
                    r.id == root_id
                        && !is_asmr(&r.base)
                        && normalize(&r.base).as_ref().ok() == Some(&r.base)
                })
                .ok_or_else(|| "请选择已连接的自建 Kikoeru 资料库。".to_owned())
        })
        .await?;
    Ok(Client {
        core: core.clone(),
        root,
    })
}

// The scanner joins aliases with commas and trims them again in a child
// process. An empty list means "all libraries", not "no libraries".
fn valid_folder(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 512
        && name.trim() == name
        && !name.contains(',')
        && !name.chars().any(char::is_control)
}

fn number(code: &str) -> Result<u32, String> {
    code.strip_prefix("RJ")
        .filter(|s| s.len() <= 8 && s.bytes().all(|c| c.is_ascii_digit()))
        .and_then(|s| s.parse().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| "无效的 RJ 作品编号。".into())
}

// Express limits the JSON body to 5 MiB. Reject before persisting a pending
// job so a user can submit a smaller selection for the same work.
pub(crate) fn validate_submission(body: &Value) -> Result<(), String> {
    if serde_json::to_vec(body).map_err(|_| INCOMPATIBLE)?.len() > 5 * 1024 * 1024 {
        return Err("所选文件清单超过 Kikoeru 的 5 MB 限制，请减少所选文件。".into());
    }
    Ok(())
}

impl Client {
    pub(crate) fn base(&self) -> &str {
        &self.root.base
    }

    pub(crate) fn scope(&self) -> String {
        self.root.scope()
    }

    async fn request(&self, path: &str, body: Option<&Value>) -> Result<Value, String> {
        session::request(&self.core, &self.root, path, body)
            .await
            .map_err(|e| {
                if e.starts_with("KIKOERU_ERROR:auth_required:") {
                    ACCESS.into()
                } else if session::missing(&e) {
                    INCOMPATIBLE.into()
                } else {
                    e.strip_prefix("KIKOERU_ERROR:offline:")
                        .or_else(|| e.strip_prefix("KIKOERU_ERROR:incompatible:"))
                        .unwrap_or(&e)
                        .to_owned()
                }
            })
    }

    pub(crate) async fn targets(&self) -> Result<(Vec<String>, bool), String> {
        let data = self.request("/api/config/admin", None).await?;
        let config = &data["config"];
        let roots = config["rootFolders"].as_array().ok_or(INCOMPATIBLE)?;
        let mut names = HashSet::new();
        let mut local = Vec::new();
        for root in roots {
            let Some(name) = root["name"].as_str().filter(|n| valid_folder(n)) else {
                continue;
            };
            if !names.insert(name) {
                return Err("Kikoeru 媒体库别名重复，请先在服务器中改为不同名称。".into());
            }
            // Older releases omit type for filesystem roots. OpenList
            // and future provider types must not be offered as targets.
            if root.get("type").is_none() || root["type"] == "local" {
                local.push(name.to_owned());
            }
        }
        let watcher = match config.get("enableFileWatcher") {
            None => false,
            Some(v) => v.as_bool().ok_or(INCOMPATIBLE)?,
        };
        Ok((local, watcher))
    }

    // Raw tasks contain remote URLs and server paths. The job adapter
    // selects only the matching local jobs and builds safe public records.
    pub(crate) async fn tasks(&self) -> Result<Vec<Value>, String> {
        let mut data = self.request("/api/syncer/task", None).await?;
        if data["success"] == true {
            if let Value::Array(items) = data["info"].take() {
                return Ok(items);
            }
        }
        Err(INCOMPATIBLE.into())
    }

    async fn post(&self, path: &str, body: &Value) -> Result<(), String> {
        if self.request(path, Some(body)).await?["success"] != true {
            return Err("Kikoeru 未确认同步操作，请先刷新任务状态。".into());
        }
        Ok(())
    }

    pub(crate) async fn submit(&self, body: &Value) -> Result<(), String> {
        validate_submission(body)?;
        // Some releases acknowledge a submission without returning taskId.
        self.post("/api/syncer", body).await
    }

    pub(crate) async fn control(&self, id: &str, restart: bool) -> Result<(), String> {
        let id = identifier(&json!(id)).map_err(|_| "无效的 Kikoeru 同步任务编号。")?;
        let verb = if restart { "restart" } else { "stop" };
        self.post(&format!("/api/syncer/task/{verb}?id={id}"), &json!({}))
            .await
    }

    pub(crate) async fn contains(&self, code: &str) -> Result<bool, String> {
        number(code)?;
        let sources = InventorySources(vec![self.root.clone()]);
        let found =
            crate::services::contains_kikoeru(&self.core, &sources, self.base(), code).await;
        self.root.check_current(&self.core).await?;
        found.ok_or_else(|| "无法确认 Kikoeru 是否已收录该作品，请检查连接和权限。".into())
    }

    pub(crate) async fn tracks(&self, code: &str) -> Result<Value, String> {
        let path = format!("/api/tracks/{}?v=2", number(code)?);
        let tree = self.request(&path, None).await?;
        if !tree.is_array() {
            return Err("Kikoeru 返回的作品文件列表格式不兼容。".into());
        }
        Ok(tree)
    }

    pub(crate) async fn scan(&self, folder: &str) -> Result<(), String> {
        // Configuration may have changed while the server was downloading.
        // Avoid running the manual scanner alongside a file watcher.
        let (names, watching) = self.targets().await?;
        if !names.iter().any(|n| n == folder) {
            return Err("Kikoeru 目标媒体库已变更，请检查下载设置。".into());
        }
        if watching {
            return Err("Kikoeru 已启用文件监听，请等待自动入库。".into());
        }
        let plan = session::routing::plan(&self.core, &self.root).await?;
        plan.run(
            &self.core,
            false,
            |base| async move {
                let grant = session::read_access_at(
                    &self.core,
                    self.root.clone(),
                    self.scope(),
                    Instant::now(),
                    base.into(),
                )
                .await?;
                socket::scan(&self.core.http, base, grant.token.as_deref(), folder).await?;
                self.root.check_current(&self.core).await
            },
            |r| r.is_err(),
        )
        .await
    }
}

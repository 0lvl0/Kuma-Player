use super::*;
use crate::routes::Preference;

// A removal can race a probe, login, or route check. Track it only for the
// lifetime of this process, without keeping a usable address or credential.
pub(super) fn revision(db: &Connection, base: &str) -> Result<u64, String> {
    db.query_row(
        "SELECT coalesce(max(rowid),0) FROM kikoeru_revocations WHERE server=?",
        [Sha256::digest(base).as_slice()],
        |row| row.get(0),
    )
    .map_err(db_error)
}

// Keep the existing work IDs and local history. A different login at this
// address must not reactivate the removed account's library on reconnect.
fn history_key(base: &str, username: Option<&str>) -> String {
    let mut hash = Sha256::new();
    hash.update(base);
    hash.update([0]);
    hash.update(username.unwrap_or_default());
    format!("{REMOVED_ROOT_PREFIX}{}", hex::encode(hash.finalize()))
}

pub(super) fn restore(
    db: &Connection,
    base: &str,
    prepared: Option<&Session>,
) -> Result<bool, String> {
    let current = routing::username(db, base)?;
    let username = prepared.map(|s| s.username.as_str()).or(current.as_deref());
    let key = history_key(base, username);
    let id = db
        .query_row(
            "SELECT id FROM library_roots WHERE type='kikoeru' AND asmr=0
             AND status='removed' AND preserve_history=0 AND path=?",
            [&key],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    let Some(id) = id else {
        return Ok(false);
    };
    // A different account may have connected since removal. Put its root
    // aside first, so neither account can overwrite the other's unique path.
    if current.as_deref() != username {
        detach(db, base, current.as_deref())?;
    }
    library::rebind(db, id, &key, base, true).map_err(|_| invalid("无法恢复该连接的播放进度。"))?;
    Ok(true)
}

fn detach(tx: &Connection, base: &str, username: Option<&str>) -> Result<Option<u64>, String> {
    let root: Option<u64> = tx
        .query_row(
            "UPDATE library_roots SET status='removed', preserve_history=0,
             name='', last_error=NULL, last_seen_at=NULL
             WHERE type='kikoeru' AND asmr=0 AND path=?1 RETURNING id",
            [base],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(id) = root {
        library::rebind(tx, id, base, &history_key(base, username), true)
            .map_err(|_| invalid("无法保留该连接的播放进度。"))?;
        tx.execute(
            "DELETE FROM kikoeru_resources WHERE work_id GLOB ?",
            [format!("kikoeru:root-{id}:*")],
        )
        .map_err(db_error)?;
        tx.execute("DELETE FROM kikoeru_routes WHERE root_id=?", [id])
            .map_err(db_error)?;
    }
    Ok(root)
}

pub(in crate::kikoeru) fn remove_connection(core: &Core, payload: &Value) -> Result<Value, String> {
    let raw = payload["serverUrl"]
        .as_str()
        .filter(|s| !s.contains(char::is_control) && !s.contains('\\'))
        .ok_or_else(|| invalid("请指定要移除的自建 Kikoeru 地址。"))?;
    // A saved HTTP address can be ineligible for new connections. Only use
    // its exact database key for deletion, never for requests or login.
    let base = normalize(raw).or_else(|error| {
        if Url::parse(raw).is_ok_and(|url| {
            http(&url)
                && url.query().is_none()
                && url.fragment().is_none()
                && check_transport(&url).is_err()
        }) {
            Ok(raw.to_owned())
        } else {
            Err(error)
        }
    })?;
    if is_asmr(&base) {
        return Err(invalid("只能移除自建 Kikoeru 连接。"));
    }
    let db = database(core)?;
    let tx = db.unchecked_transaction().map_err(db_error)?;
    let username = routing::username(&tx, &base)?;
    let root = detach(&tx, &base, username.as_deref())?;
    tx.execute("DELETE FROM kikoeru_accounts WHERE base=?", [&base])
        .map_err(db_error)?;
    // Keep independent endpoints. Explicitly clear reverse preferences so
    // automatic inference cannot immediately choose a different backup.
    let own = tx
        .execute("DELETE FROM kikoeru_routes WHERE base=?", [&base])
        .map_err(db_error)?;
    let reverse = tx
        .execute(
            "UPDATE kikoeru_routes SET preference=?1
         WHERE CASE WHEN json_valid(preference) THEN json_extract(preference,'$.alternate') END=?2",
            params![json!(Preference::default()).to_string(), base],
        )
        .map_err(db_error)?;
    if root.is_none() && username.is_none() && own + reverse == 0 {
        return Err(invalid("该 Kikoeru 连接不存在或已移除。"));
    }
    tx.execute(
        "INSERT INTO kikoeru_revocations(server,root_id) VALUES(?,?)",
        params![Sha256::digest(&base).as_slice(), root],
    )
    .map_err(db_error)?;
    let roots = library::list_roots(core, &tx, None).map_err(|e| e.to_string())?;
    tx.commit().map_err(db_error)?;
    if let Some(id) = root {
        core.offline.cancel_source(id);
    }
    // Anonymous alternate-only addresses have neither a root nor a saved
    // account, so no grant trigger would invalidate the cached route.
    if reverse > 0 {
        core.kikoeru.grant_epoch.fetch_add(1, Ordering::Release);
    }
    drop(db);
    core.emit("routes:changed", json!("kikoeru"));
    Ok(roots)
}

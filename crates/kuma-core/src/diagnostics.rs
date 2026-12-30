//! A small local incident log. Never persist URLs, file names, server responses,
//! account identifiers or arbitrary strings originating in the renderer.
use crate::Core;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const LIMIT: usize = 80;
const UNAVAILABLE: &str = "暂时无法读取播放诊断。";

pub(super) fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS media_events (
            id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, kind TEXT NOT NULL,
            code INTEGER NOT NULL, repeats INTEGER NOT NULL DEFAULT 1
        )",
    )
    .map_err(|_| UNAVAILABLE.to_owned())
}

fn record(db: &Connection, at: i64, kind: &str, code: u16) -> rusqlite::Result<()> {
    // A single outage may fail dozens of resources in the same viewport.
    let updated = db.execute(
        "UPDATE media_events SET repeats = repeats + 1, at_ms = ?1
         WHERE id = (SELECT max(id) FROM media_events)
         AND kind = ?2 AND code = ?3 AND at_ms BETWEEN ?1 - 5000 AND ?1",
        params![at, kind, code],
    )?;
    if updated == 0 {
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO media_events (at_ms, kind, code) VALUES (?1, ?2, ?3)",
            params![at, kind, code],
        )?;
        tx.execute(
            "DELETE FROM media_events WHERE id <= (SELECT max(id) FROM media_events) - ?1",
            [LIMIT],
        )?;
        tx.commit()?;
    }
    Ok(())
}

fn list(db: &Connection) -> rusqlite::Result<Value> {
    let mut query = db
        .prepare("SELECT id,at_ms,kind,code,repeats FROM media_events ORDER BY id DESC LIMIT ?1")?;
    let rows = query.query_map([LIMIT], |row| {
        Ok(json!({
            "id": row.get::<_,i64>(0)?, "at": row.get::<_,i64>(1)?,
            "kind": row.get::<_,String>(2)?, "code": row.get::<_,u16>(3)?,
            "count": row.get::<_,i64>(4)?
        }))
    })?;
    Ok(Value::Array(rows.collect::<rusqlite::Result<Vec<_>>>()?))
}

impl Core {
    pub(crate) fn record_media_failure(&self, upstream: bool, status: u16) {
        if (400..600).contains(&status) && status != 416 {
            // Diagnostics must not block a media response behind a settings change.
            if let Ok(db) = self.store.try_lock() {
                let kind = if upstream { "upstream" } else { "gateway" };
                let _ = record(&db, chrono::Utc::now().timestamp_millis(), kind, status);
            }
        }
    }

    pub(super) fn diagnostics(&self, channel: &str, payload: &Value) -> Result<Value, String> {
        let db = self.store.lock().map_err(|_| UNAVAILABLE)?;
        match channel {
            "diagnostics:list" => list(&db),
            "diagnostics:clear" => db
                .execute("DELETE FROM media_events", [])
                .map(|_| Value::Null),
            "diagnostics:record" => {
                let kind = payload.as_str().ok_or("无效的播放事件。")?;
                if !matches!(
                    kind,
                    "offline"
                        | "online"
                        | "network-change"
                        | "resumed"
                        | "gateway-restarted"
                        | "gateway-failed"
                        | "interrupted"
                        | "interruption-ended"
                        | "headphones-removed"
                        | "audio-reset"
                        | "stalled"
                        | "network-error"
                        | "decode-error"
                        | "source-error"
                        | "retry"
                        | "retry-failed"
                        | "recovered"
                        | "memory-warning"
                ) {
                    return Err("未知的播放事件。".into());
                }
                record(&db, chrono::Utc::now().timestamp_millis(), kind, 0).map(|_| Value::Null)
            }
            _ => return Err("未知的播放诊断操作。".into()),
        }
        .map_err(|_| UNAVAILABLE.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incidents_are_bounded_grouped_and_do_not_accept_text() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        assert!(core
            .diagnostics("diagnostics:record", &json!("https://example.com/track"))
            .is_err());
        assert!(core
            .diagnostics(
                "diagnostics:record",
                &json!({"kind":"stalled","url":"secret"})
            )
            .is_err());
        for i in 0..100 {
            core.record_media_failure(true, 500 + i);
        }
        core.record_media_failure(false, 416);
        core.record_media_failure(false, 200);
        core.record_media_failure(false, 503);
        core.record_media_failure(false, 503);
        drop(core);
        let reopened = Core::open(dir.path().into()).unwrap();
        let logs = reopened
            .diagnostics("diagnostics:list", &Value::Null)
            .unwrap();
        assert_eq!(logs.as_array().unwrap().len(), LIMIT);
        assert_eq!(logs[0]["count"], 2);
        assert_eq!(logs[0]["kind"], "gateway");
        assert_eq!(logs[1]["kind"], "upstream");
        assert_eq!(logs[1]["code"], 599);
        assert_eq!(logs[LIMIT - 1]["code"], 521);
        reopened
            .diagnostics("diagnostics:clear", &Value::Null)
            .unwrap();
        assert_eq!(
            reopened
                .diagnostics("diagnostics:list", &Value::Null)
                .unwrap(),
            json!([])
        );
    }

    #[test]
    fn separate_outages_do_not_collapse_or_replace_each_other() {
        let db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        for at in [10, 20, 5030, 9000, 5] {
            record(&db, at, "stalled", 0).unwrap();
        }
        let events = list(&db).unwrap();
        assert_eq!(events.as_array().unwrap().len(), 3);
        assert_eq!(events[1]["count"], 2);
        assert_eq!(events[1]["at"], 9000);
    }
}

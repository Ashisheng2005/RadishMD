use rusqlite::{backup::Backup, params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const CHAT_DB: &str = "chats.db";

static CHATS: Mutex<Option<Connection>> = Mutex::new(None);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatListItem {
    pub id: String,
    pub title: String,
    pub updated_at: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRecord {
    pub id: String,
    pub title: String,
    pub updated_at: i64,
    pub model_key: Option<String>,
    pub thinking: String,
    pub usage_input: Option<i64>,
    pub usage_cached: Option<i64>,
    pub body: String,
}

fn migrate_legacy_chat_db(app: &tauri::AppHandle, destination: &Path) -> Result<(), String> {
    let candidates = super::legacy_storage_candidates(app, CHAT_DB);
    migrate_chat_db_from(&candidates, destination)
}

fn migrate_chat_db_from(candidates: &[PathBuf], destination: &Path) -> Result<(), String> {
    if destination.exists() {
        return Ok(());
    }
    for legacy in candidates {
        if legacy == destination || !legacy.is_file() {
            continue;
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let temporary = destination.with_file_name(format!(
            ".{CHAT_DB}.migrating-{}-{}.tmp",
            std::process::id(),
            nonce
        ));
        let result = (|| -> Result<(), String> {
            let source = Connection::open_with_flags(&legacy, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|error| error.to_string())?;
            let mut target = Connection::open(&temporary).map_err(|error| error.to_string())?;
            {
                let backup =
                    Backup::new(&source, &mut target).map_err(|error| error.to_string())?;
                backup
                    .run_to_completion(100, Duration::from_millis(10), None)
                    .map_err(|error| error.to_string())?;
            }
            drop(target);
            drop(source);
            fs::rename(&temporary, destination).map_err(|error| error.to_string())
        })();
        match result {
            Ok(()) => {
                eprintln!(
                    "[RadishMD][storage] migrated {CHAT_DB} from {} into {}",
                    legacy.display(),
                    destination.display()
                );
                return Ok(());
            }
            Err(error) => {
                let _ = fs::remove_file(&temporary);
                eprintln!(
                    "[RadishMD][storage] failed to migrate {CHAT_DB} from {} into {}: {error}",
                    legacy.display(),
                    destination.display()
                );
                return Err(format!("迁移旧聊天数据库失败: {error}"));
            }
        }
    }
    Ok(())
}

fn with_chats<T>(
    app: &tauri::AppHandle,
    f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>,
) -> Result<T, String> {
    let mut guard = CHATS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        let path = super::relative_storage_path(CHAT_DB)?;
        migrate_legacy_chat_db(app, &path)?;
        let conn = Connection::open(path).map_err(|error| error.to_string())?;
        conn.query_row("PRAGMA journal_mode=WAL", (), |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversations (
               id TEXT PRIMARY KEY,
               title TEXT NOT NULL,
               updated_at INTEGER NOT NULL,
               model_key TEXT,
               thinking TEXT NOT NULL,
               usage_input INTEGER,
               usage_cached INTEGER,
               body TEXT NOT NULL
             );",
        )
        .map_err(|error| error.to_string())?;
        *guard = Some(conn);
    }
    f(guard.as_ref().unwrap()).map_err(|error| error.to_string())
}

fn read_record(row: &rusqlite::Row) -> rusqlite::Result<ChatRecord> {
    Ok(ChatRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        updated_at: row.get(2)?,
        model_key: row.get(3)?,
        thinking: row.get(4)?,
        usage_input: row.get(5)?,
        usage_cached: row.get(6)?,
        body: row.get(7)?,
    })
}

#[tauri::command]
pub fn chat_list(app: tauri::AppHandle) -> Result<Vec<ChatListItem>, String> {
    with_chats(&app, |conn| {
        let mut statement = conn.prepare(
            "SELECT id, title, updated_at FROM conversations ORDER BY updated_at DESC",
        )?;
        let rows = statement.query_map((), |row| {
            Ok(ChatListItem {
                id: row.get(0)?,
                title: row.get(1)?,
                updated_at: row.get(2)?,
            })
        })?;
        rows.collect()
    })
}

#[tauri::command]
pub fn chat_load(app: tauri::AppHandle, id: String) -> Result<Option<ChatRecord>, String> {
    with_chats(&app, |conn| {
        match conn.query_row(
            "SELECT id, title, updated_at, model_key, thinking, usage_input, usage_cached, body
             FROM conversations WHERE id = ?1",
            [&id],
            read_record,
        ) {
            Ok(record) => Ok(Some(record)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(error) => Err(error),
        }
    })
}

#[tauri::command]
pub fn chat_save(app: tauri::AppHandle, record: ChatRecord) -> Result<(), String> {
    if record.id.trim().is_empty() || record.body.trim().is_empty() {
        return Err("对话记录不完整".to_string());
    }
    with_chats(&app, |conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO conversations (id, title, updated_at, model_key, thinking, usage_input, usage_cached, body)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               updated_at = excluded.updated_at,
               model_key = excluded.model_key,
               thinking = excluded.thinking,
               usage_input = excluded.usage_input,
               usage_cached = excluded.usage_cached,
               body = excluded.body",
            params![
                record.id,
                record.title,
                record.updated_at,
                record.model_key,
                record.thinking,
                record.usage_input,
                record.usage_cached,
                record.body
            ],
        )?;
        tx.commit()?;
        Ok(())
    })
}

#[tauri::command]
pub fn chat_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    with_chats(&app, |conn| {
        conn.execute("DELETE FROM conversations WHERE id = ?1", [&id])?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "radishmd-chat-test-{name}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn migrates_a_legacy_chat_database() {
        let root = temp_root("migration");
        let legacy = root.join("legacy.db");
        let destination = root.join("data").join(CHAT_DB);
        fs::create_dir_all(destination.parent().unwrap()).unwrap();
        let source = Connection::open(&legacy).unwrap();
        source
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL);
                 INSERT INTO conversations (id, title) VALUES ('one', '旧对话');",
            )
            .unwrap();

        migrate_chat_db_from(&[legacy], &destination).unwrap();
        drop(source);

        let migrated = Connection::open(&destination).unwrap();
        let title: String = migrated
            .query_row(
                "SELECT title FROM conversations WHERE id = 'one'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(title, "旧对话");
        drop(migrated);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn failed_migration_does_not_leave_an_empty_database() {
        let root = temp_root("failure");
        let legacy = root.join("legacy.db");
        let destination = root.join("data").join(CHAT_DB);
        fs::create_dir_all(destination.parent().unwrap()).unwrap();
        fs::write(&legacy, b"not a sqlite database").unwrap();

        assert!(migrate_chat_db_from(&[legacy], &destination).is_err());
        assert!(!destination.exists());
        let leftovers = fs::read_dir(destination.parent().unwrap())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".migrating-"))
            .count();
        assert_eq!(leftovers, 0);
        let _ = fs::remove_dir_all(root);
    }
}

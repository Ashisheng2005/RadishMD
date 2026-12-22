use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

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

fn with_chats<T>(f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, String> {
    let mut guard = CHATS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        let path = super::relative_storage_path(CHAT_DB)?;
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
pub fn chat_list() -> Result<Vec<ChatListItem>, String> {
    with_chats(|conn| {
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
pub fn chat_load(id: String) -> Result<Option<ChatRecord>, String> {
    with_chats(|conn| {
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
pub fn chat_save(record: ChatRecord) -> Result<(), String> {
    if record.id.trim().is_empty() || record.body.trim().is_empty() {
        return Err("对话记录不完整".to_string());
    }
    with_chats(|conn| {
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
pub fn chat_delete(id: String) -> Result<(), String> {
    with_chats(|conn| {
        conn.execute("DELETE FROM conversations WHERE id = ?1", [&id])?;
        Ok(())
    })
}

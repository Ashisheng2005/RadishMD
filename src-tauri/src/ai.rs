use base64::Engine;
use reqwest::header::{HeaderName, HeaderValue};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

const AI_FILE_NAME: &str = "ai.json";
const AI_HTTP_EVENT: &str = "radishmd://ai-http";

struct ActiveChat {
    request_id: String,
    group_id: String,
    cancel: watch::Sender<bool>,
}

static ACTIVE_CHAT: Mutex<Option<ActiveChat>> = Mutex::new(None);

fn chat_lock() -> std::sync::MutexGuard<'static, Option<ActiveChat>> {
    ACTIVE_CHAT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn wait_cancelled(cancel: &mut watch::Receiver<bool>) {
    loop {
        let cancelled = *cancel.borrow();
        if cancelled {
            return;
        }
        if cancel.changed().await.is_err() {
            return;
        }
    }
}

#[tauri::command]
pub fn load_ai_config(app: AppHandle) -> Result<Option<String>, String> {
    crate::load_storage_file(&app, AI_FILE_NAME)
}

#[tauri::command]
pub fn save_ai_config(content: String) -> Result<(), String> {
    crate::save_storage_file(AI_FILE_NAME, &content)
}

fn http_client() -> Result<reqwest::Client, String> {
    // Async reqwest has no default request timeout. Connect is bounded separately; a
    // silent stream is cancelled through the watch channel from ai_chat_cancel.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| error.to_string())
}

#[derive(Deserialize)]
pub struct HttpArgs {
    #[serde(rename = "requestId")]
    request_id: String,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    #[serde(rename = "bodyBase64")]
    body_base64: String,
    #[serde(rename = "envName")]
    env_name: Option<String>,
    #[serde(rename = "groupId")]
    group_id: Option<String>,
}

fn set_header(headers: &mut HashMap<String, String>, name: &str, value: String) -> bool {
    let Some(key) = headers.keys().find(|key| key.eq_ignore_ascii_case(name)).cloned() else {
        return false;
    };
    headers.insert(key, value);
    true
}

fn emit_http(app: &AppHandle, request_id: &str, payload: Value) {
    let mut body = payload;
    if let Some(obj) = body.as_object_mut() {
        obj.insert("requestId".to_string(), json!(request_id));
    }
    let _ = app.emit(AI_HTTP_EVENT, body);
}

fn apply_env_header(headers: &mut HashMap<String, String>, env_name: &Option<String>) -> Result<(), String> {
    let Some(name) = env_name.as_ref().map(|value| value.trim()).filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    if !name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
        return Err("环境变量名无效".to_string());
    }
    let value = std::env::var(name).map_err(|_| format!("未检测到环境变量 {name}"))?;
    if value.is_empty() {
        return Err(format!("未检测到环境变量 {name}"));
    }
    if set_header(headers, "x-api-key", value.clone()) || set_header(headers, "x-goog-api-key", value.clone()) {
        return Ok(());
    }
    let bearer = format!("Bearer {value}");
    if !set_header(headers, "authorization", bearer.clone()) {
        headers.insert("authorization".to_string(), bearer);
    }
    Ok(())
}

#[tauri::command]
pub fn ai_env_present(name: String) -> bool {
    let name = name.trim();
    if name.is_empty() || !name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
        return false;
    }
    std::env::var(name).ok().is_some_and(|value| !value.is_empty())
}

async fn run_http_stream(
    app: AppHandle,
    request_id: String,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
    mut cancel: watch::Receiver<bool>,
) {
    let http = match http_client() {
        Ok(http) => http,
        Err(error) => {
            emit_http(&app, &request_id, json!({ "kind": "error", "text": error }));
            return;
        }
    };
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::POST);
    let mut request = http.request(method, &url);
    for (key, value) in &headers {
        if key.eq_ignore_ascii_case("content-length") || key.eq_ignore_ascii_case("host") {
            continue;
        }
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(key.as_bytes()), HeaderValue::from_str(value)) {
            request = request.header(name, value);
        }
    }
    if !body.is_empty() {
        request = request.body(body);
    }

    let response = tokio::select! {
        _ = wait_cancelled(&mut cancel) => {
            emit_http(&app, &request_id, json!({ "kind": "error", "text": "请求已取消" }));
            return;
        }
        result = request.send() => match result {
            Ok(response) => response,
            Err(error) => {
                emit_http(&app, &request_id, json!({ "kind": "error", "text": error.to_string() }));
                return;
            }
        }
    };

    let status = response.status().as_u16();
    let response_headers: HashMap<String, String> = response
        .headers()
        .iter()
        .filter_map(|(key, value)| value.to_str().ok().map(|text| (key.to_string(), text.to_string())))
        .collect();
    emit_http(&app, &request_id, json!({ "kind": "head", "status": status, "headers": response_headers }));

    let mut response = response;
    loop {
        tokio::select! {
            _ = wait_cancelled(&mut cancel) => {
                emit_http(&app, &request_id, json!({ "kind": "error", "text": "请求已取消" }));
                return;
            }
            result = response.chunk() => match result {
                Ok(Some(chunk)) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&chunk);
                    emit_http(&app, &request_id, json!({ "kind": "chunk", "data": data }));
                }
                Ok(None) => break,
                Err(error) => {
                    emit_http(&app, &request_id, json!({ "kind": "error", "text": error.to_string() }));
                    return;
                }
            }
        }
    }
    emit_http(&app, &request_id, json!({ "kind": "end" }));
}

#[tauri::command]
pub fn ai_chat_cancel(request_id: String) {
    let active = chat_lock();
    if let Some(chat) = active.as_ref() {
        if chat.request_id == request_id || chat.group_id == request_id {
            let _ = chat.cancel.send(true);
        }
    }
}

#[tauri::command]
pub async fn ai_http_stream(app: AppHandle, args: HttpArgs) -> Result<(), String> {
    let mut headers = args.headers;
    apply_env_header(&mut headers, &args.env_name)?;
    let body = base64::engine::general_purpose::STANDARD
        .decode(args.body_base64.as_bytes())
        .map_err(|error| error.to_string())?;
    let (cancel_tx, cancel_rx) = watch::channel(false);
    {
        let mut active = chat_lock();
        if let Some(previous) = active.take() {
            let _ = previous.cancel.send(true);
        }
        *active = Some(ActiveChat {
            request_id: args.request_id.clone(),
            group_id: args.group_id.unwrap_or_else(|| args.request_id.clone()),
            cancel: cancel_tx,
        });
    }
    let request_id = args.request_id;
    tauri::async_runtime::spawn(run_http_stream(
        app,
        request_id,
        args.method,
        args.url,
        headers,
        body,
        cancel_rx,
    ));
    Ok(())
}

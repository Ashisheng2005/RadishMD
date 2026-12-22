use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const AI_FILE_NAME: &str = "ai.json";
const AI_EVENT: &str = "radishmd://ai-chunk";
const AI_HTTP_EVENT: &str = "radishmd://ai-http";

struct ActiveChat {
    request_id: String,
    group_id: String,
    cancel: std::sync::Arc<AtomicBool>,
}

static ACTIVE_CHAT: Mutex<Option<ActiveChat>> = Mutex::new(None);

fn chat_lock() -> std::sync::MutexGuard<'static, Option<ActiveChat>> {
    ACTIVE_CHAT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Deserialize)]
pub struct AiProfile {
    #[serde(rename = "baseUrl")]
    base_url: String,
    #[serde(rename = "modelName")]
    model_name: String,
    #[serde(rename = "apiKey")]
    api_key: String,
}

#[derive(Deserialize)]
pub struct ChatArgs {
    #[serde(rename = "requestId")]
    request_id: String,
    profile: AiProfile,
    messages: Vec<Value>,
    thinking: String,
    tools: Vec<Value>,
}

fn join_url(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim().trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

fn vendor_of(profile: &AiProfile) -> &'static str {
    let model = profile.model_name.to_ascii_lowercase();
    let host = profile.base_url.to_ascii_lowercase();
    if model.starts_with("deepseek") || host.contains("deepseek") {
        "deepseek"
    } else if model.starts_with("qwen") || host.contains("dashscope") || host.contains("aliyuncs") {
        "qwen"
    } else {
        "openai"
    }
}

fn apply_thinking(body: &mut Value, vendor: &str, thinking: &str) {
    if thinking == "off" {
        // These two vendors think unless the request explicitly turns it off.
        match vendor {
            "deepseek" => body["thinking"] = json!({ "type": "disabled" }),
            "qwen" => {
                body["enable_thinking"] = json!(false);
                body["chat_template_kwargs"] = json!({ "enable_thinking": false });
            }
            _ => {}
        }
        return;
    }

    let effort = if thinking == "low" || thinking == "high" {
        thinking
    } else {
        "medium"
    };
    match vendor {
        "deepseek" => {
            body["thinking"] = json!({ "type": "enabled" });
            body["reasoning_effort"] = json!(effort);
        }
        "qwen" => {
            body["enable_thinking"] = json!(true);
            body["chat_template_kwargs"] = json!({ "enable_thinking": true });
        }
        _ => body["reasoning_effort"] = json!(effort),
    }
}

fn outgoing_messages(messages: &[Value], vendor: &str, has_tools: bool) -> Vec<Value> {
    let keep_reasoning = vendor == "deepseek" && has_tools;
    messages
        .iter()
        .map(|message| {
            let mut next = message.clone();
            let Some(obj) = next.as_object_mut() else {
                return next;
            };
            if let Some(value) = obj.remove("reasoningContent") {
                if !obj.contains_key("reasoning_content") {
                    obj.insert("reasoning_content".to_string(), value);
                }
            }
            let reasoning = obj
                .get("reasoning_content")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            if !keep_reasoning || reasoning.is_empty() {
                obj.remove("reasoning_content");
            }
            let has_calls = obj
                .get("tool_calls")
                .and_then(|value| value.as_array())
                .is_some_and(|calls| !calls.is_empty());
            let empty_content = match obj.get("content").and_then(|value| value.as_str()) {
                Some(text) => text.is_empty(),
                None => true,
            };
            if has_calls && empty_content {
                obj.insert("content".to_string(), Value::Null);
            }
            next
        })
        .collect()
}

fn client(timeout: Option<Duration>) -> Result<reqwest::blocking::Client, String> {
    let mut builder = reqwest::blocking::Client::builder().connect_timeout(Duration::from_secs(15));
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().map_err(|error| error.to_string())
}

fn error_text(status: reqwest::StatusCode, body: String) -> String {
    let trimmed = body.chars().take(200).collect::<String>();
    if trimmed.is_empty() {
        format!("HTTP {}", status.as_u16())
    } else {
        format!("HTTP {}: {}", status.as_u16(), trimmed)
    }
}

fn probe_once(http: &reqwest::blocking::Client, profile: &AiProfile, path: &str, body: Option<Value>) -> Result<reqwest::blocking::Response, String> {
    let url = join_url(&profile.base_url, path);
    let request = if let Some(body) = body {
        http.post(url).json(&body)
    } else {
        http.get(url)
    };
    request
        .header("Authorization", format!("Bearer {}", profile.api_key))
        .send()
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn load_ai_config(app: AppHandle) -> Result<Option<String>, String> {
    crate::load_storage_file(&app, AI_FILE_NAME)
}

#[tauri::command]
pub fn save_ai_config(content: String) -> Result<(), String> {
    crate::save_storage_file(AI_FILE_NAME, &content)
}

#[tauri::command]
pub fn ai_probe_provider(profile: AiProfile) -> Result<(), String> {
    let http = client(Some(Duration::from_secs(10)))?;
    let listed = probe_once(&http, &profile, "models", None)?;
    if listed.status().is_success() {
        return Ok(());
    }
    if listed.status().as_u16() != 404 && listed.status().as_u16() != 405 {
        let status = listed.status();
        let body = listed.text().unwrap_or_default();
        return Err(error_text(status, body));
    }

    let ping = json!({
        "model": profile.model_name,
        "messages": [{ "role": "user", "content": "hi" }],
        "max_tokens": 1,
        "stream": false
    });
    let completed = probe_once(&http, &profile, "chat/completions", Some(ping))?;
    if completed.status().is_success() {
        return Ok(());
    }
    let status = completed.status();
    let body = completed.text().unwrap_or_default();
    Err(error_text(status, body))
}

fn emit_chunk(app: &AppHandle, request_id: &str, kind: &str, text: Option<String>, finish_reason: Option<String>, tool_call: Option<Value>) {
    let _ = app.emit(
        AI_EVENT,
        json!({
            "requestId": request_id,
            "kind": kind,
            "text": text,
            "finishReason": finish_reason,
            "toolCall": tool_call,
        }),
    );
}

fn text_of(value: &Value, key: &str) -> Option<String> {
    match value.get(key)? {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Object(object) => object
            .get("content")
            .or_else(|| object.get("text"))
            .and_then(|item| item.as_str())
            .filter(|text| !text.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

fn emit_delta(app: &AppHandle, request_id: &str, delta: &Value) {
    if let Some(text) = text_of(delta, "content") {
        emit_chunk(app, request_id, "content", Some(text), None, None);
    }
    if let Some(text) = text_of(delta, "reasoning_content").or_else(|| text_of(delta, "reasoning")) {
        emit_chunk(app, request_id, "reasoning", Some(text), None, None);
    }
    let Some(calls) = delta.get("tool_calls").and_then(|value| value.as_array()) else {
        return;
    };
    for call in calls {
        let function = call.get("function").cloned().unwrap_or(Value::Null);
        emit_chunk(
            app,
            request_id,
            "tool_delta",
            None,
            None,
            Some(json!({
                "index": call.get("index").and_then(|value| value.as_u64()).unwrap_or(0),
                "id": call.get("id").and_then(|value| value.as_str()).unwrap_or(""),
                "name": function.get("name").and_then(|value| value.as_str()).unwrap_or(""),
                "argumentsDelta": function.get("arguments").and_then(|value| value.as_str()).unwrap_or(""),
            })),
        );
    }
}

fn finish_reason_of(choice: &Value) -> Option<String> {
    choice
        .get("finish_reason")
        .and_then(|value| value.as_str())
        .filter(|reason| !reason.is_empty() && *reason != "null")
        .map(str::to_string)
}

fn emit_message(app: &AppHandle, request_id: &str, message: &Value, finish_reason: Option<String>) {
    if let Some(text) = text_of(message, "content") {
        emit_chunk(app, request_id, "content", Some(text), None, None);
    }
    if let Some(text) = text_of(message, "reasoning_content").or_else(|| text_of(message, "reasoning")) {
        emit_chunk(app, request_id, "reasoning", Some(text), None, None);
    }
    if let Some(calls) = message.get("tool_calls").and_then(|value| value.as_array()) {
        for (index, call) in calls.iter().enumerate() {
            let function = call.get("function").cloned().unwrap_or(Value::Null);
            let arguments = function.get("arguments").cloned().unwrap_or(Value::Null);
            let arguments_delta = arguments.as_str().map(str::to_string).unwrap_or_else(|| arguments.to_string());
            emit_chunk(
                app,
                request_id,
                "tool_delta",
                None,
                None,
                Some(json!({
                    "index": call.get("index").and_then(|value| value.as_u64()).unwrap_or(index as u64),
                    "id": call.get("id").and_then(|value| value.as_str()).unwrap_or(""),
                    "name": function.get("name").and_then(|value| value.as_str()).unwrap_or(""),
                    "argumentsDelta": arguments_delta,
                })),
            );
        }
    }
    emit_chunk(app, request_id, "done", None, finish_reason, None);
}

fn read_stream(app: AppHandle, request_id: String, response: reqwest::blocking::Response, cancel: std::sync::Arc<AtomicBool>) {
    let mut finish_reason = None;
    let mut saw_sse = false;
    let mut raw = String::new();
    let reader = BufReader::new(response);
    for line in reader.lines() {
        if cancel.load(Ordering::SeqCst) {
            emit_chunk(&app, &request_id, "done", None, Some("cancelled".to_string()), None);
            return;
        }
        let Ok(line) = line else {
            emit_chunk(&app, &request_id, "error", Some("读取响应失败".to_string()), None, None);
            return;
        };
        raw.push_str(&line);
        raw.push('\n');
        let line = line.trim().trim_end_matches('\r');
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        saw_sse = true;
        let data = data.trim();
        if data == "[DONE]" {
            break;
        }
        let Ok(payload) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        let choice = payload.pointer("/choices/0");
        if let Some(choice) = choice {
            if let Some(reason) = finish_reason_of(choice) {
                finish_reason = Some(reason);
            }
            if let Some(delta) = choice.get("delta") {
                emit_delta(&app, &request_id, delta);
            } else if let Some(message) = choice.get("message") {
                emit_message(&app, &request_id, message, finish_reason.clone());
                return;
            }
        }
    }
    if !saw_sse {
        if let Ok(payload) = serde_json::from_str::<Value>(raw.trim()) {
            if let Some(choice) = payload.pointer("/choices/0") {
                let reason = finish_reason_of(choice);
                if let Some(message) = choice.get("message") {
                    emit_message(&app, &request_id, message, reason);
                    return;
                }
            }
            emit_chunk(&app, &request_id, "error", Some("响应不是流式数据".to_string()), None, None);
            return;
        }
    }
    emit_chunk(&app, &request_id, "done", None, finish_reason, None);
}

#[derive(Deserialize)]
pub struct HttpArgs {
    #[serde(rename = "requestId")]
    request_id: String,
    method: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
    #[serde(rename = "bodyBase64")]
    body_base64: String,
    #[serde(rename = "envName")]
    env_name: Option<String>,
    #[serde(rename = "groupId")]
    group_id: Option<String>,
}

fn set_header(headers: &mut std::collections::HashMap<String, String>, name: &str, value: String) -> bool {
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

fn apply_env_header(headers: &mut std::collections::HashMap<String, String>, env_name: &Option<String>) -> Result<(), String> {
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

#[tauri::command]
pub fn ai_http_stream(app: AppHandle, args: HttpArgs) -> Result<(), String> {
    let mut headers = args.headers;
    apply_env_header(&mut headers, &args.env_name)?;
    let body = base64::engine::general_purpose::STANDARD
        .decode(args.body_base64.as_bytes())
        .map_err(|error| error.to_string())?;
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    {
        let mut active = chat_lock();
        if let Some(previous) = active.take() {
            previous.cancel.store(true, Ordering::SeqCst);
        }
        *active = Some(ActiveChat {
            request_id: args.request_id.clone(),
            group_id: args.group_id.clone().unwrap_or_else(|| args.request_id.clone()),
            cancel: cancel.clone(),
        });
    }
    let request_id = args.request_id.clone();
    let method = args.method;
    let url = args.url;
    thread::spawn(move || {
        let http = match client(None) {
            Ok(http) => http,
            Err(error) => {
                emit_http(&app, &request_id, json!({ "kind": "error", "text": error }));
                return;
            }
        };
        let mut request = http.request(method.parse().unwrap_or(reqwest::Method::POST), &url);
        for (key, value) in &headers {
            if key.eq_ignore_ascii_case("authorization") || key.eq_ignore_ascii_case("x-goog-api-key") {
                request = request.header(key, value);
            } else if !key.eq_ignore_ascii_case("content-length") && !key.eq_ignore_ascii_case("host") {
                request = request.header(key, value);
            }
        }
        if !body.is_empty() {
            request = request.body(body);
        }
        let response = match request.send() {
            Ok(response) => response,
            Err(error) => {
                emit_http(&app, &request_id, json!({ "kind": "error", "text": error.to_string() }));
                return;
            }
        };
        let status = response.status().as_u16();
        let response_headers: std::collections::HashMap<String, String> = response
            .headers()
            .iter()
            .filter_map(|(key, value)| value.to_str().ok().map(|text| (key.to_string(), text.to_string())))
            .collect();
        emit_http(&app, &request_id, json!({ "kind": "head", "status": status, "headers": response_headers }));
        let mut reader = response;
        let mut buffer = [0u8; 8192];
        loop {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            match std::io::Read::read(&mut reader, &mut buffer) {
                Ok(0) => break,
                Ok(size) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&buffer[..size]);
                    emit_http(&app, &request_id, json!({ "kind": "chunk", "data": data }));
                }
                Err(error) => {
                    emit_http(&app, &request_id, json!({ "kind": "error", "text": error.to_string() }));
                    return;
                }
            }
        }
        emit_http(&app, &request_id, json!({ "kind": "end" }));
    });
    Ok(())
}

#[tauri::command]
pub fn ai_chat_cancel(request_id: String) {
    let active = chat_lock();
    if let Some(chat) = active.as_ref() {
        if chat.request_id == request_id || chat.group_id == request_id {
            chat.cancel.store(true, Ordering::SeqCst);
        }
    }
}

#[tauri::command]
pub fn ai_chat_stream(app: AppHandle, args: ChatArgs) -> Result<(), String> {
    if args.profile.base_url.trim().is_empty() || args.profile.model_name.trim().is_empty() {
        return Err("模型配置不完整".to_string());
    }

    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    {
        let mut active = chat_lock();
        if let Some(previous) = active.take() {
            previous.cancel.store(true, Ordering::SeqCst);
        }
        *active = Some(ActiveChat {
            request_id: args.request_id.clone(),
            group_id: args.request_id.clone(),
            cancel: cancel.clone(),
        });
    }

    let vendor = vendor_of(&args.profile);
    let has_tools = !args.tools.is_empty();
    let mut body = json!({
        "model": args.profile.model_name,
        "messages": outgoing_messages(&args.messages, vendor, has_tools),
        "stream": true,
    });
    if has_tools {
        body["tools"] = json!(args.tools);
        body["tool_choice"] = json!("auto");
    }
    apply_thinking(&mut body, vendor, &args.thinking);

    let url = join_url(&args.profile.base_url, "chat/completions");
    let api_key = args.profile.api_key.clone();
    let request_id = args.request_id.clone();
    thread::spawn(move || {
        let http = match client(None) {
            Ok(http) => http,
            Err(error) => {
                emit_chunk(&app, &request_id, "error", Some(error), None, None);
                return;
            }
        };
        let response = http
            .post(url)
            .header("Authorization", format!("Bearer {api_key}"))
            .json(&body)
            .send();
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                emit_chunk(&app, &request_id, "error", Some(error.to_string()), None, None);
                return;
            }
        };
        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().unwrap_or_default();
            emit_chunk(&app, &request_id, "error", Some(error_text(status, text)), None, None);
            return;
        }
        read_stream(app, request_id, response, cancel);
    });
    Ok(())
}

use base64::{engine::general_purpose::STANDARD as base64_engine, Engine as _};
use notify::{recommended_watcher, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, LazyLock, Mutex, OnceLock,
};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri::{Emitter, WindowEvent};
use tauri_plugin_cli::CliExt;

mod ai;
mod chat_store;
mod export_pdf;

const GITHUB_OWNER: &str = "Ashisheng2005";
const GITHUB_REPO: &str = "RadishMD";
const UPDATE_DOWNLOAD_PROGRESS_EVENT: &str = "radishmd://update-download-progress";
/// Relative directory created under the software directory or, when that is not
/// writable, under the OS app-data directory.
const RELATIVE_STORAGE_DIR: &str = "data";
const SESSION_FILE_NAME: &str = "session.json";
const SETTINGS_FILE_NAME: &str = "settings.json";
const MAX_EPUB_BYTES: u64 = 200 * 1024 * 1024;
const MAX_EPUB_ENTRIES: u16 = 5000;
const MAX_EPUB_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: String,
    published_at: Option<String>,
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Serialize)]
struct UpdateAsset {
    name: String,
    download_url: String,
    size: u64,
    is_preferred: bool,
}

#[derive(Serialize)]
struct UpdateCheckResult {
    current_version: String,
    latest_version: String,
    release_name: Option<String>,
    release_notes: Option<String>,
    release_url: String,
    published_at: Option<String>,
    has_update: bool,
    assets: Vec<UpdateAsset>,
}

#[derive(Clone, Serialize)]
struct DownloadProgress {
    download_id: String,
    asset_name: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    progress: Option<f64>,
}

#[derive(Serialize)]
struct FileSnapshot {
    content: String,
    modified: Option<u64>,
}

#[derive(Serialize)]
struct DirectoryEntry {
    name: String,
    path: String,
    is_directory: bool,
}

static FILE_WATCHER: LazyLock<Mutex<Option<(String, RecommendedWatcher)>>> =
    LazyLock::new(|| Mutex::new(None));

static PENDING_OPENED_FILES: LazyLock<Mutex<Vec<String>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));

static CLOSE_CONFIRMED: AtomicBool = AtomicBool::new(false);

/// Resolved once at startup so every load, save, and the chat database use the
/// same directory instead of mixing executable-dir and app-data files.
static STORAGE_DIRECTORY: OnceLock<Result<PathBuf, String>> = OnceLock::new();

#[derive(Default)]
struct DownloadCancellationRegistry {
    tokens: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl DownloadCancellationRegistry {
    fn register(&self, download_id: &str) -> Result<Arc<AtomicBool>, String> {
        let token = Arc::new(AtomicBool::new(false));
        let mut tokens = self
            .tokens
            .lock()
            .map_err(|_| "Failed to lock download registry".to_string())?;
        tokens.insert(download_id.to_string(), token.clone());
        Ok(token)
    }

    fn cancel(&self, download_id: &str) -> Result<bool, String> {
        let tokens = self
            .tokens
            .lock()
            .map_err(|_| "Failed to lock download registry".to_string())?;

        if let Some(token) = tokens.get(download_id) {
            token.store(true, Ordering::SeqCst);
            return Ok(true);
        }

        Ok(false)
    }

    fn remove(&self, download_id: &str) {
        if let Ok(mut tokens) = self.tokens.lock() {
            tokens.remove(download_id);
        }
    }
}

fn read_dir_recursive(dir: &std::path::PathBuf, files: &mut Vec<String>) -> std::io::Result<()> {
    if dir.is_dir() {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() {
                read_dir_recursive(&path, files)?;
            } else if path.is_file() {
                files.push(path.to_string_lossy().to_string());
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn read_directory(path: String) -> Result<Vec<String>, String> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", path));
    }
    let mut files = Vec::new();
    read_dir_recursive(&dir, &mut files).map_err(|e| e.to_string())?;
    Ok(files)
}

#[tauri::command]
fn read_directory_entries(path: String) -> Result<Vec<DirectoryEntry>, String> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", path));
    }

    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let entry_path = entry.path();
        let metadata = entry.metadata().map_err(|e| e.to_string())?;

        if !metadata.is_dir() && !metadata.is_file() {
            continue;
        }

        let name = entry_path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.to_string())
            .unwrap_or_else(|| entry_path.to_string_lossy().to_string());

        entries.push(DirectoryEntry {
            name,
            path: entry_path.to_string_lossy().to_string(),
            is_directory: metadata.is_dir(),
        });
    }

    entries.sort_by(|left, right| {
        right
            .is_directory
            .cmp(&left.is_directory)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });

    Ok(entries)
}

#[tauri::command]
fn is_directory(path: String) -> bool {
    PathBuf::from(path).is_dir()
}

#[tauri::command]
fn path_status(path: String) -> Result<String, String> {
    match fs::metadata(&path) {
        Ok(metadata) if metadata.is_dir() => Ok("dir".to_string()),
        Ok(_) => Ok("file".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok("missing".to_string()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_file_snapshot(path: String) -> Result<FileSnapshot, String> {
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let modified = fs::metadata(&path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64);

    Ok(FileSnapshot { content, modified })
}

fn find_zip_eocd(bytes: &[u8]) -> Option<usize> {
    let start = bytes.len().saturating_sub(22 + u16::MAX as usize);
    for offset in (start..=bytes.len().checked_sub(22)?).rev() {
        if bytes.get(offset..offset + 4) != Some(b"PK\x05\x06") {
            continue;
        }
        let comment_len = u16::from_le_bytes([bytes[offset + 20], bytes[offset + 21]]) as usize;
        if offset + 22 + comment_len == bytes.len() {
            return Some(offset);
        }
    }
    None
}

fn validate_epub_archive(bytes: &[u8]) -> Result<(), String> {
    const INVALID: &str = "文件不是有效的 EPUB 压缩包，可能已损坏。";
    let eocd = find_zip_eocd(bytes).ok_or_else(|| INVALID.to_string())?;
    let u16_at = |offset: usize| -> Result<u16, String> {
        bytes
            .get(offset..offset + 2)
            .map(|value| u16::from_le_bytes([value[0], value[1]]))
            .ok_or_else(|| INVALID.to_string())
    };
    let u32_at = |offset: usize| -> Result<u32, String> {
        bytes
            .get(offset..offset + 4)
            .map(|value| u32::from_le_bytes([value[0], value[1], value[2], value[3]]))
            .ok_or_else(|| INVALID.to_string())
    };

    if u16_at(eocd + 4)? != 0 || u16_at(eocd + 6)? != 0 {
        return Err("不支持分卷 EPUB 压缩包".to_string());
    }
    let entries_on_disk = u16_at(eocd + 8)?;
    let total_entries = u16_at(eocd + 10)?;
    let directory_size = u32_at(eocd + 12)? as u64;
    let directory_offset = u32_at(eocd + 16)? as u64;
    if entries_on_disk != total_entries {
        return Err(INVALID.to_string());
    }
    if total_entries > MAX_EPUB_ENTRIES {
        return Err(format!("EPUB 内文件数量超过 {MAX_EPUB_ENTRIES} 个上限"));
    }
    if total_entries == u16::MAX
        || directory_size == u32::MAX as u64
        || directory_offset == u32::MAX as u64
    {
        return Err("EPUB 压缩结构过大或不受支持".to_string());
    }
    let directory_end = directory_offset
        .checked_add(directory_size)
        .filter(|end| *end <= eocd as u64)
        .ok_or_else(|| INVALID.to_string())?;

    let mut cursor = directory_offset as usize;
    let mut total_bytes = 0u64;
    for _ in 0..total_entries {
        if u32_at(cursor)? != 0x0201_4b50 {
            return Err(INVALID.to_string());
        }
        let flags = u16_at(cursor + 8)?;
        if flags & 1 != 0 {
            return Err("EPUB 包含加密内容，暂不支持".to_string());
        }
        let uncompressed_size = u32_at(cursor + 24)? as u64;
        if uncompressed_size == u32::MAX as u64 {
            return Err("EPUB 压缩结构过大或不受支持".to_string());
        }
        total_bytes += uncompressed_size;
        if total_bytes > MAX_EPUB_UNCOMPRESSED_BYTES {
            return Err(format!(
                "EPUB 解压后内容超过 {} MB 上限",
                MAX_EPUB_UNCOMPRESSED_BYTES / (1024 * 1024)
            ));
        }
        let name_len = u16_at(cursor + 28)? as usize;
        let extra_len = u16_at(cursor + 30)? as usize;
        let comment_len = u16_at(cursor + 32)? as usize;
        cursor = cursor
            .checked_add(46 + name_len + extra_len + comment_len)
            .filter(|next| *next <= directory_end as usize)
            .ok_or_else(|| INVALID.to_string())?;
    }
    if cursor != directory_end as usize {
        return Err(INVALID.to_string());
    }
    Ok(())
}

fn read_epub_file(path: &Path) -> Result<Vec<u8>, String> {
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("epub"))
    {
        return Err("仅支持读取 EPUB 文件".to_string());
    }
    let metadata = fs::metadata(path).map_err(|error| format!("读取 EPUB 失败: {error}"))?;
    if !metadata.is_file() {
        return Err("EPUB 路径不是文件".to_string());
    }
    if metadata.len() > MAX_EPUB_BYTES {
        return Err("EPUB 文件超过 200 MB 上限".to_string());
    }
    let bytes = fs::read(path).map_err(|error| format!("读取 EPUB 失败: {error}"))?;
    validate_epub_archive(&bytes)?;
    Ok(bytes)
}

#[tauri::command]
fn read_epub_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    read_epub_file(Path::new(&path)).map(tauri::ipc::Response::new)
}

fn modified_timestamp(path: &std::path::Path) -> Option<u64> {
    fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
}

#[cfg(windows)]
fn replace_file_atomically(
    source: &std::path::Path,
    target: &std::path::Path,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(
            existing_file_name: *const u16,
            new_file_name: *const u16,
            flags: u32,
        ) -> i32;
    }

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    let source_wide: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let target_wide: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let result = unsafe {
        MoveFileExW(
            source_wide.as_ptr(),
            target_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_file_atomically(
    source: &std::path::Path,
    target: &std::path::Path,
) -> Result<(), String> {
    fs::rename(source, target).map_err(|e| e.to_string())
}

fn atomic_write_text(path: &std::path::Path, content: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid file path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "Invalid file name".to_string())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let temporary_path = parent.join(format!(
        ".{}.radishmd-{}-{}.tmp",
        file_name,
        std::process::id(),
        nonce
    ));

    let result = (|| -> Result<(), String> {
        let mut temporary = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary_path)
            .map_err(|e| e.to_string())?;
        temporary
            .write_all(content.as_bytes())
            .map_err(|e| e.to_string())?;
        temporary.sync_all().map_err(|e| e.to_string())?;
        drop(temporary);

        // The temporary file lives beside the destination, so the platform
        // replacement operation is atomic and keeps the old file on failure.
        replace_file_atomically(&temporary_path, path)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }

    result
}

#[tauri::command]
fn write_file(path: String, content: String) -> Result<(), String> {
    let file_path = PathBuf::from(&path);
    if file_path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
    {
        return Err("PDF 文件不支持文本写入".to_string());
    }
    atomic_write_text(&file_path, &content)
}

#[tauri::command]
fn write_file_atomic(
    path: String,
    content: String,
    expected_modified: Option<u64>,
) -> Result<FileSnapshot, String> {
    let file_path = PathBuf::from(&path);
    if file_path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
    {
        return Err("PDF 文件不支持文本写入".to_string());
    }
    let current_modified = modified_timestamp(&file_path);
    if expected_modified.is_some() && current_modified != expected_modified {
        return Err("conflict: 文件已在外部修改".to_string());
    }

    atomic_write_text(&file_path, &content)?;
    let modified = modified_timestamp(&file_path);
    Ok(FileSnapshot { content, modified })
}

#[tauri::command]
fn get_file_name(file_path: String) -> Result<String, String> {
    let path = PathBuf::from(&file_path);
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Invalid file path".to_string())
}

#[tauri::command]
fn read_image_as_data_url(path: String) -> Result<String, String> {
    let data = fs::read(&path).map_err(|e| e.to_string())?;
    let mime = if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".gif") {
        "image/gif"
    } else if path.ends_with(".webp") {
        "image/webp"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".ico") {
        "image/x-icon"
    } else {
        "image/jpeg"
    };
    let base64 = base64_engine.encode(&data);
    Ok(format!("data:{};base64,{}", mime, base64))
}

#[tauri::command]
fn read_file_as_data_url(path: String) -> Result<String, String> {
    let data = fs::read(&path).map_err(|e| e.to_string())?;
    let mime = if path.ends_with(".pdf") {
        "application/pdf"
    } else if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".gif") {
        "image/gif"
    } else if path.ends_with(".webp") {
        "image/webp"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".ico") {
        "image/x-icon"
    } else {
        "application/octet-stream"
    };
    let base64 = base64_engine.encode(&data);
    Ok(format!("data:{};base64,{}", mime, base64))
}

#[tauri::command]
fn get_cli_file_path(app: tauri::AppHandle) -> Option<String> {
    let cli = app.cli();
    let matches = cli.matches().ok()?;
    matches
        .args
        .get("file")
        .cloned()
        .and_then(|file_arg| file_arg.value.as_str().map(|s| s.to_string()))
}

#[tauri::command]
fn take_opened_files() -> Vec<String> {
    match PENDING_OPENED_FILES.lock() {
        Ok(mut pending) => {
            let files = pending.drain(..).collect::<Vec<_>>();
            eprintln!("[RadishMD][tauri] take_opened_files count={}", files.len());
            files
        }
        Err(_) => Vec::new(),
    }
}

fn software_directory() -> Result<PathBuf, String> {
    std::env::current_exe()
        .map_err(|error| error.to_string())?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "无法定位软件目录".to_string())
}

fn ensure_writable_directory(directory: &Path) -> Result<(), String> {
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let probe = directory.join(format!(
        ".radishmd-write-test-{}-{}.tmp",
        std::process::id(),
        nonce
    ));
    match fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe);
            Ok(())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn init_storage_directory(app: &tauri::AppHandle) {
    let result = (|| {
        let mut errors = Vec::new();
        let exe_storage = software_directory()
            .ok()
            .map(|directory| directory.join(RELATIVE_STORAGE_DIR));
        let app_data_storage = app
            .path()
            .app_data_dir()
            .ok()
            .map(|directory| directory.join(RELATIVE_STORAGE_DIR));
        let candidates = ordered_storage_candidates(exe_storage, app_data_storage);
        for directory in candidates {
            match ensure_writable_directory(&directory) {
                Ok(()) => {
                    eprintln!(
                        "[RadishMD][storage] using directory {}",
                        directory.display()
                    );
                    return Ok(directory);
                }
                Err(error) => errors.push(format!("{}: {error}", directory.display())),
            }
        }
        Err(format!("无法确定可写存储目录: {}", errors.join("; ")))
    })();
    let _ = STORAGE_DIRECTORY.set(result);
}

fn storage_directory_has_files(directory: &Path) -> bool {
    let Ok(entries) = fs::read_dir(directory) else {
        return false;
    };
    entries.flatten().any(|entry| {
        !entry.file_name().to_string_lossy().starts_with('.')
            && entry.file_type().map(|kind| kind.is_file()).unwrap_or(false)
    })
}

fn ordered_storage_candidates(
    exe_storage: Option<PathBuf>,
    app_data_storage: Option<PathBuf>,
) -> Vec<PathBuf> {
    let prefer_app_data = app_data_storage
        .as_deref()
        .is_some_and(storage_directory_has_files);
    if prefer_app_data {
        [app_data_storage, exe_storage].into_iter().flatten().collect()
    } else {
        [exe_storage, app_data_storage].into_iter().flatten().collect()
    }
}

fn storage_directory() -> Result<PathBuf, String> {
    match STORAGE_DIRECTORY.get() {
        Some(Ok(directory)) => Ok(directory.clone()),
        Some(Err(error)) => Err(error.clone()),
        None => Err("存储目录尚未初始化".to_string()),
    }
}

pub(crate) fn relative_storage_path(file_name: &str) -> Result<PathBuf, String> {
    let directory = storage_directory()?;
    fs::create_dir_all(&directory).map_err(|error| {
        format!(
            "无法创建存储目录 {}: {}",
            directory.display(),
            error
        )
    })?;
    Ok(directory.join(file_name))
}

fn read_optional_text(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn legacy_storage_candidates(app: &tauri::AppHandle, file_name: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe_dir) = software_directory() {
        candidates.push(exe_dir.join(RELATIVE_STORAGE_DIR).join(file_name));
    }
    if let Ok(app_data_dir) = app.path().app_data_dir() {
        candidates.push(app_data_dir.join(RELATIVE_STORAGE_DIR).join(file_name));
        candidates.push(app_data_dir.join(file_name));
    }
    candidates
}

pub(crate) fn load_storage_file(app: &tauri::AppHandle, file_name: &str) -> Result<Option<String>, String> {
    let path = relative_storage_path(file_name)?;
    if let Some(content) = read_optional_text(&path)? {
        return Ok(Some(content));
    }

    for legacy_path in legacy_storage_candidates(app, file_name) {
        if legacy_path == path {
            continue;
        }
        let legacy = match read_optional_text(&legacy_path) {
            Ok(Some(content)) => content,
            Ok(None) => continue,
            Err(error) => {
                eprintln!(
                    "[RadishMD][storage] failed to read legacy {file_name} from {}: {error}",
                    legacy_path.display()
                );
                continue;
            }
        };
        match atomic_write_text(&path, &legacy) {
            Ok(()) => eprintln!(
                "[RadishMD][storage] migrated {file_name} from {} into {}",
                legacy_path.display(),
                path.display()
            ),
            Err(error) => eprintln!(
                "[RadishMD][storage] failed to migrate {file_name} from {} into {}: {error}",
                legacy_path.display(),
                path.display()
            ),
        }
        return Ok(Some(legacy));
    }
    Ok(None)
}

pub(crate) fn save_storage_file(file_name: &str, content: &str) -> Result<(), String> {
    atomic_write_text(&relative_storage_path(file_name)?, content)
}

#[tauri::command]
fn load_editor_session(app: tauri::AppHandle) -> Result<Option<String>, String> {
    load_storage_file(&app, SESSION_FILE_NAME)
}

#[tauri::command]
fn save_editor_session(_app: tauri::AppHandle, content: String) -> Result<(), String> {
    save_storage_file(SESSION_FILE_NAME, &content)
}

#[tauri::command]
fn load_app_settings(app: tauri::AppHandle) -> Result<Option<String>, String> {
    load_storage_file(&app, SETTINGS_FILE_NAME)
}

#[tauri::command]
fn save_app_settings(_app: tauri::AppHandle, content: String) -> Result<(), String> {
    save_storage_file(SETTINGS_FILE_NAME, &content)
}

fn normalize_version(version: &str) -> String {
    version.trim().trim_start_matches(['v', 'V']).to_string()
}

fn asset_priority(asset_name: &str) -> i32 {
    let lower_name = asset_name.to_ascii_lowercase();

    #[cfg(target_os = "windows")]
    {
        if lower_name.ends_with(".msi") {
            return 100;
        }

        if lower_name.ends_with(".exe") {
            return 90;
        }

        if lower_name.ends_with(".zip") {
            return 80;
        }
    }

    #[cfg(target_os = "macos")]
    {
        if lower_name.ends_with(".dmg") {
            return 100;
        }

        if lower_name.ends_with(".pkg") {
            return 90;
        }

        if lower_name.ends_with(".zip") {
            return 80;
        }
    }

    #[cfg(target_os = "linux")]
    {
        if lower_name.ends_with(".deb") {
            return 100;
        }

        if lower_name.ends_with(".rpm") {
            return 95;
        }

        if lower_name.ends_with(".appimage") {
            return 90;
        }

        if lower_name.ends_with(".tar.gz") {
            return 80;
        }

        if lower_name.ends_with(".zip") {
            return 70;
        }
    }

    if lower_name.ends_with(".zip") {
        return 10;
    }

    0
}

fn build_github_client(app: &tauri::AppHandle) -> Result<reqwest::blocking::Client, String> {
    let user_agent = format!("RadishMD/{}", app.package_info().version);

    reqwest::blocking::Client::builder()
        .user_agent(user_agent)
        .build()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn check_latest_release(app: tauri::AppHandle) -> Result<UpdateCheckResult, String> {
    let client = build_github_client(&app)?;
    let release_url = format!(
        "https://api.github.com/repos/{}/{}/releases/latest",
        GITHUB_OWNER, GITHUB_REPO
    );

    let release = client
        .get(release_url)
        .send()
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json::<GitHubRelease>()
        .map_err(|e| e.to_string())?;

    let current_version = app.package_info().version.to_string();
    let current_normalized = normalize_version(&current_version);
    let latest_version = normalize_version(&release.tag_name);

    let has_update = match (
        semver::Version::parse(&current_normalized),
        semver::Version::parse(&latest_version),
    ) {
        (Ok(current), Ok(latest)) => latest > current,
        _ => current_normalized != latest_version,
    };

    let mut assets: Vec<UpdateAsset> = release
        .assets
        .into_iter()
        .map(|asset| UpdateAsset {
            is_preferred: asset_priority(&asset.name) > 0,
            name: asset.name,
            download_url: asset.browser_download_url,
            size: asset.size,
        })
        .collect();

    assets.sort_by(|left, right| {
        asset_priority(&right.name)
            .cmp(&asset_priority(&left.name))
            .then(left.name.cmp(&right.name))
    });

    Ok(UpdateCheckResult {
        current_version,
        latest_version,
        release_name: release.name,
        release_notes: release.body,
        release_url: release.html_url,
        published_at: release.published_at,
        has_update,
        assets,
    })
}

#[tauri::command]
async fn download_release_asset(
    app: tauri::AppHandle,
    download_id: String,
    asset_name: String,
    asset_url: String,
    save_path: String,
    cancellation_registry: tauri::State<'_, DownloadCancellationRegistry>,
) -> Result<(), String> {
    let cancellation_token = cancellation_registry.register(&download_id)?;
    let download_id_for_cleanup = download_id.clone();

    let download_result = tauri::async_runtime::spawn_blocking(move || {
        download_release_asset_blocking(
            &app,
            &download_id,
            &asset_name,
            &asset_url,
            &save_path,
            &cancellation_token,
        )
    })
    .await;

    cancellation_registry.remove(&download_id_for_cleanup);

    download_result.map_err(|e| e.to_string())?
}

fn download_release_asset_blocking(
    app: &tauri::AppHandle,
    download_id: &str,
    asset_name: &str,
    asset_url: &str,
    save_path: &str,
    cancellation_token: &Arc<AtomicBool>,
) -> Result<(), String> {
    let path = PathBuf::from(save_path);
    let result = (|| -> Result<(), String> {
        let client = build_github_client(app)?;
        let mut response = client
            .get(asset_url)
            .send()
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?;

        let total_bytes = response.content_length();
        let mut downloaded_bytes = 0u64;

        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }

        let mut file = fs::File::create(&path).map_err(|e| e.to_string())?;
        let mut buffer = [0u8; 16 * 1024];

        loop {
            if cancellation_token.load(Ordering::SeqCst) {
                return Err("download cancelled".to_string());
            }

            let bytes_read = response.read(&mut buffer).map_err(|e| e.to_string())?;

            if bytes_read == 0 {
                break;
            }

            if cancellation_token.load(Ordering::SeqCst) {
                return Err("download cancelled".to_string());
            }

            file.write_all(&buffer[..bytes_read])
                .map_err(|e| e.to_string())?;
            downloaded_bytes += bytes_read as u64;

            let progress = total_bytes.map(|total| downloaded_bytes as f64 / total as f64);

            let _ = app.emit(
                UPDATE_DOWNLOAD_PROGRESS_EVENT,
                DownloadProgress {
                    download_id: download_id.to_string(),
                    asset_name: asset_name.to_string(),
                    downloaded_bytes,
                    total_bytes,
                    progress,
                },
            );
        }

        file.flush().map_err(|e| e.to_string())?;

        let _ = app.emit(
            UPDATE_DOWNLOAD_PROGRESS_EVENT,
            DownloadProgress {
                download_id: download_id.to_string(),
                asset_name: asset_name.to_string(),
                downloaded_bytes,
                total_bytes,
                progress: Some(1.0),
            },
        );

        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&path);
    }

    result
}

#[tauri::command]
fn cancel_download(
    download_id: String,
    cancellation_registry: tauri::State<'_, DownloadCancellationRegistry>,
) -> Result<(), String> {
    if cancellation_registry.cancel(&download_id)? {
        Ok(())
    } else {
        Err("download not found".to_string())
    }
}

#[tauri::command]
fn watch_file_changes(app: tauri::AppHandle, file_path: String) -> Result<(), String> {
    let mut watcher_slot = FILE_WATCHER
        .lock()
        .map_err(|_| "Failed to lock file watcher".to_string())?;

    if watcher_slot
        .as_ref()
        .map(|(current_path, _)| current_path == &file_path)
        .unwrap_or(false)
    {
        return Ok(());
    }

    watcher_slot.take();

    let watched_path = file_path.clone();
    let app_handle = app.clone();
    let mut watcher = recommended_watcher(move |result: notify::Result<Event>| {
        if result.is_ok() {
            let _ = app_handle.emit("radishmd://file-changed", watched_path.clone());
        }
    })
    .map_err(|e| e.to_string())?;

    watcher
        .watch(
            PathBuf::from(&file_path).as_path(),
            RecursiveMode::NonRecursive,
        )
        .map_err(|e| e.to_string())?;

    *watcher_slot = Some((file_path, watcher));
    Ok(())
}

#[tauri::command]
fn clear_file_watcher() -> Result<(), String> {
    let mut watcher_slot = FILE_WATCHER
        .lock()
        .map_err(|_| "Failed to lock file watcher".to_string())?;
    watcher_slot.take();
    Ok(())
}

#[tauri::command]
fn rename_file(old_path: String, new_path: String) -> Result<(), String> {
    let old = PathBuf::from(&old_path);
    let new = PathBuf::from(&new_path);

    if !old.exists() {
        return Err(format!("Source path does not exist: {}", old_path));
    }

    if new.exists() {
        return Err(format!("Target path already exists: {}", new_path));
    }

    fs::rename(&old, &new).map_err(|e| e.to_string())
}

#[tauri::command]
fn move_path(old_path: String, new_path: String) -> Result<(), String> {
    let old = PathBuf::from(&old_path);
    let new = PathBuf::from(&new_path);

    if !old.exists() {
        return Err(format!("Source path does not exist: {}", old_path));
    }
    if new.exists() {
        return Err(format!("Target path already exists: {}", new_path));
    }
    if let Some(parent) = new.parent() {
        if !parent.is_dir() {
            return Err(format!(
                "Target directory does not exist: {}",
                parent.display()
            ));
        }
    }

    fs::rename(&old, &new).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_file(path: String) -> Result<(), String> {
    let file_path = PathBuf::from(&path);

    if !file_path.exists() {
        return Err(format!("File does not exist: {}", path));
    }

    if !file_path.is_file() {
        return Err(format!("Not a file: {}", path));
    }

    fs::remove_file(&file_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_directory(path: String) -> Result<(), String> {
    let dir_path = PathBuf::from(&path);

    if !dir_path.exists() {
        return Err(format!("Directory does not exist: {}", path));
    }

    if !dir_path.is_dir() {
        return Err(format!("Not a directory: {}", path));
    }

    fs::remove_dir_all(&dir_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn create_file(path: String, content: String) -> Result<(), String> {
    let file_path = PathBuf::from(&path);

    if file_path.exists() {
        return Err(format!("File already exists: {}", path));
    }

    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file_path)
        .map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn create_directory(path: String) -> Result<(), String> {
    let dir_path = PathBuf::from(&path);

    if dir_path.exists() {
        return Err(format!("Directory already exists: {}", path));
    }

    fs::create_dir_all(&dir_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);

    if !target.exists() {
        return Err(format!("Path does not exist: {}", path));
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg("/select,")
            .arg(&target)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&target)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "linux")]
    {
        let dir = if target.is_dir() {
            target.clone()
        } else {
            target.parent().unwrap_or(&target).to_path_buf()
        };
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
fn confirm_close(app: tauri::AppHandle) {
    CLOSE_CONFIRMED.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_cli::init())
        .manage(DownloadCancellationRegistry::default())
        .invoke_handler(tauri::generate_handler![
            read_file,
            read_file_snapshot,
            read_epub_bytes,
            write_file,
            write_file_atomic,
            get_file_name,
            read_directory,
            read_directory_entries,
            is_directory,
            path_status,
            read_image_as_data_url,
            read_file_as_data_url,
            get_cli_file_path,
            take_opened_files,
            load_editor_session,
            save_editor_session,
            load_app_settings,
            save_app_settings,
            get_app_version,
            check_latest_release,
            download_release_asset,
            cancel_download,
            watch_file_changes,
            clear_file_watcher,
            rename_file,
            move_path,
            delete_file,
            delete_directory,
            create_file,
            create_directory,
            reveal_in_explorer,
            confirm_close,
            export_pdf::take_export_html,
            export_pdf::finish_export_render,
            export_pdf::fail_export_render,
            export_pdf::close_export_preview,
            export_pdf::prepare_export_preview,
            export_pdf::export_pdf,
            ai::load_ai_config,
            ai::save_ai_config,
            ai::ai_chat_cancel,
            ai::ai_http_stream,
            ai::ai_env_present,
            chat_store::chat_list,
            chat_store::chat_load,
            chat_store::chat_save,
            chat_store::chat_delete
        ])
        .setup(|app| {
            init_storage_directory(app.handle());
            let window = app.get_webview_window("main").unwrap();
            window.set_title("RadishMD").ok();

            // Handle window close request to check for unsaved changes
            let window_clone = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // If close was already confirmed, allow it
                    if CLOSE_CONFIRMED.load(Ordering::SeqCst) {
                        return;
                    }
                    // Emit event to frontend to handle unsaved changes confirmation
                    let _ = window_clone.emit("radishmd://close-requested", ());
                    // Prevent automatic close - frontend will handle and call confirm_close
                    api.prevent_close();
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app_handle, _event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = _event {
            eprintln!("[RadishMD][tauri] RunEvent::Opened urls={:?}", urls);
            let file_paths = urls
                .into_iter()
                .filter_map(|url| url.to_file_path().ok())
                .map(|path| path.to_string_lossy().into_owned())
                .collect::<Vec<_>>();

            if file_paths.is_empty() {
                eprintln!("[RadishMD][tauri] RunEvent::Opened no file paths resolved");
                return;
            }

            eprintln!(
                "[RadishMD][tauri] RunEvent::Opened file_paths={:?}",
                file_paths
            );
            if let Ok(mut pending) = PENDING_OPENED_FILES.lock() {
                pending.extend(file_paths.iter().cloned());
            }

            for file_path in file_paths {
                let _ = _app_handle.emit("radishmd://file-opened", file_path);
            }
        }
    });
}

#[cfg(test)]
mod storage_tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "radishmd-storage-test-{name}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn stored_zip(files: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let mut archive = Vec::new();
        let mut directory = Vec::new();
        for (name, data, uncompressed_size) in files {
            let name = name.as_bytes();
            let local_offset = archive.len() as u32;
            archive.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            archive.extend_from_slice(&20u16.to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(&0u32.to_le_bytes());
            archive.extend_from_slice(&(data.len() as u32).to_le_bytes());
            archive.extend_from_slice(&uncompressed_size.to_le_bytes());
            archive.extend_from_slice(&(name.len() as u16).to_le_bytes());
            archive.extend_from_slice(&0u16.to_le_bytes());
            archive.extend_from_slice(name);
            archive.extend_from_slice(data);

            directory.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            directory.extend_from_slice(&20u16.to_le_bytes());
            directory.extend_from_slice(&20u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u32.to_le_bytes());
            directory.extend_from_slice(&(data.len() as u32).to_le_bytes());
            directory.extend_from_slice(&uncompressed_size.to_le_bytes());
            directory.extend_from_slice(&(name.len() as u16).to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes());
            directory.extend_from_slice(&0u32.to_le_bytes());
            directory.extend_from_slice(&local_offset.to_le_bytes());
            directory.extend_from_slice(name);
        }
        let directory_offset = archive.len() as u32;
        let directory_size = directory.len() as u32;
        let count = files.len() as u16;
        archive.extend_from_slice(&directory);
        archive.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&count.to_le_bytes());
        archive.extend_from_slice(&count.to_le_bytes());
        archive.extend_from_slice(&directory_size.to_le_bytes());
        archive.extend_from_slice(&directory_offset.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive
    }

    #[test]
    fn keeps_using_app_data_once_it_has_storage_files() {
        let root = temp_root("existing-fallback");
        let exe_storage = root.join("exe-data");
        let app_data_storage = root.join("app-data").join("data");
        fs::create_dir_all(&exe_storage).unwrap();
        fs::create_dir_all(&app_data_storage).unwrap();
        fs::write(app_data_storage.join(SETTINGS_FILE_NAME), "{}").unwrap();

        let ordered = ordered_storage_candidates(
            Some(exe_storage.clone()),
            Some(app_data_storage.clone()),
        );

        assert_eq!(ordered, vec![app_data_storage, exe_storage]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ignores_hidden_probe_files_when_choosing_storage() {
        let root = temp_root("hidden-probe");
        let exe_storage = root.join("exe-data");
        let app_data_storage = root.join("app-data").join("data");
        fs::create_dir_all(&exe_storage).unwrap();
        fs::create_dir_all(&app_data_storage).unwrap();
        fs::write(
            app_data_storage.join(".radishmd-write-test-1-1.tmp"),
            "",
        )
        .unwrap();

        let ordered = ordered_storage_candidates(
            Some(exe_storage.clone()),
            Some(app_data_storage),
        );

        assert_eq!(ordered[0], exe_storage);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reads_epub_bytes_and_rejects_other_files() {
        let root = temp_root("epub-bytes");
        let epub = root.join("book.EPUB");
        let archive = stored_zip(&[
            ("mimetype", b"application/epub+zip", 20),
            ("OEBPS/chapter.xhtml", b"<html/>", 7),
        ]);
        fs::write(&epub, &archive).unwrap();

        assert_eq!(read_epub_file(&epub).unwrap(), archive);
        assert!(read_epub_file(&root.join("book.txt"))
            .unwrap_err()
            .contains("仅支持"));
        assert!(read_epub_file(&root.join("missing.epub"))
            .unwrap_err()
            .contains("读取 EPUB 失败"));

        let corrupt = root.join("corrupt.epub");
        fs::write(&corrupt, [0x50, 0x4b, 0x03, 0x04]).unwrap();
        assert!(read_epub_file(&corrupt)
            .unwrap_err()
            .contains("不是有效的 EPUB 压缩包"));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_epub_archive_bomb_metadata() {
        let names: Vec<String> = (0..=MAX_EPUB_ENTRIES)
            .map(|index| format!("chapter-{index}.xhtml"))
            .collect();
        let many_files: Vec<(&str, &[u8], u32)> = names
            .iter()
            .map(|name| (name.as_str(), &b""[..], 0))
            .collect();
        assert!(validate_epub_archive(&stored_zip(&many_files))
            .unwrap_err()
            .contains("5000 个上限"));

        let oversized = stored_zip(&[(
            "chapters/all.xhtml",
            b"",
            (MAX_EPUB_UNCOMPRESSED_BYTES + 1) as u32,
        )]);
        assert!(validate_epub_archive(&oversized)
            .unwrap_err()
            .contains("512 MB 上限"));
    }

    #[test]
    fn rejects_oversized_epub_files() {
        let root = temp_root("epub-size");
        let epub = root.join("large.epub");
        let file = fs::File::create(&epub).unwrap();
        file.set_len(MAX_EPUB_BYTES + 1).unwrap();

        assert!(read_epub_file(&epub)
            .unwrap_err()
            .contains("200 MB 上限"));
        let _ = fs::remove_dir_all(root);
    }
}

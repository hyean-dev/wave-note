#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::ipc::Response;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
struct Entry {
    path: String,
    dir: bool,
    mtime: f64,
    size: u64,
}

#[derive(Serialize)]
struct Stat {
    mtime: f64,
    size: u64,
}

fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// every file and folder under the vault, with "/" separated relative paths.
/// Folders whose name starts with "." (.obsidian, .git, .trash) are listed but not walked.
#[tauri::command]
async fn list_vault(root: String) -> Result<Vec<Entry>, String> {
    let base = PathBuf::from(&root);
    if !base.is_dir() {
        return Err(format!("폴더가 없어요: {}", root));
    }
    let mut out = Vec::new();
    let mut stack = vec![(base.clone(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let rd = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let p = if rel.is_empty() { name.clone() } else { format!("{}/{}", rel, name) };
            let meta = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.is_dir() {
                out.push(Entry { path: p.clone(), dir: true, mtime: 0.0, size: 0 });
                if !name.starts_with('.') && name != "node_modules" {
                    stack.push((e.path(), p));
                }
            } else {
                out.push(Entry { path: p, dir: false, mtime: mtime_ms(&meta), size: meta.len() });
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn read_text(path: String) -> Result<String, String> {
    let b = std::fs::read(&path).map_err(|e| e.to_string())?;
    let b = if b.starts_with(&[0xEF, 0xBB, 0xBF]) { &b[3..] } else { &b[..] };
    Ok(String::from_utf8_lossy(b).into_owned())
}

#[tauri::command]
async fn read_bytes(path: String) -> Result<Response, String> {
    std::fs::read(&path).map(Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
async fn write_text(path: String, text: String) -> Result<f64, String> {
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(p, text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(std::fs::metadata(p).map(|m| mtime_ms(&m)).unwrap_or(0.0))
}

/// raw bytes in the request body, target path (URI-encoded) in the "path" header — for pasted images
#[tauri::command]
async fn write_bytes(request: tauri::ipc::Request<'_>) -> Result<f64, String> {
    let enc = request
        .headers()
        .get("path")
        .and_then(|v| v.to_str().ok())
        .ok_or("path header missing")?
        .to_string();
    let path = percent_decode(&enc);
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("raw body expected".into()),
    };
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(p, &bytes).map_err(|e| e.to_string())?;
    Ok(std::fs::metadata(p).map(|m| mtime_ms(&m)).unwrap_or(0.0))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
async fn reveal_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string())
}

#[tauri::command]
async fn make_dir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
async fn rename_path(from: String, to: String) -> Result<(), String> {
    let t = Path::new(&to);
    // same name with different letter case is a rename of the same file on Windows
    if t.exists() && from.to_lowercase() != to.to_lowercase() {
        return Err("같은 이름이 이미 있어요".into());
    }
    if let Some(parent) = t.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&from, &to).map_err(|e| e.to_string())
}

#[tauri::command]
async fn stat_path(path: String) -> Option<Stat> {
    std::fs::metadata(&path).ok().map(|m| Stat { mtime: mtime_ms(&m), size: m.len() })
}

#[tauri::command]
async fn open_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:")) {
        return Err("열 수 없는 주소예요".into());
    }
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("볼트 폴더 고르기")
        .blocking_pick_folder()
        .and_then(|f| f.into_path().ok())
        .map(|p| p.display().to_string())
}

fn settings_file(app: &AppHandle) -> PathBuf {
    let dir = app.path().app_config_dir().unwrap_or_else(|_| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&dir);
    dir.join("settings.json")
}

#[tauri::command]
async fn get_settings(app: AppHandle) -> String {
    std::fs::read_to_string(settings_file(&app)).unwrap_or_else(|_| "{}".into())
}

#[tauri::command]
async fn set_settings(app: AppHandle, json: String) -> Result<(), String> {
    let f = settings_file(&app);
    let tmp = f.with_extension("tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}

fn make_main(app: &AppHandle) {
    let _ = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .title("Wave Note")
        .inner_size(1360.0, 880.0)
        .min_inner_size(420.0, 400.0)
        .disable_drag_drop_handler()
        .build();
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            list_vault, read_text, read_bytes, write_text, write_bytes, make_dir, rename_path, stat_path,
            open_path, open_url, reveal_path, pick_folder, get_settings, set_settings
        ])
        .setup(|app| {
            make_main(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Wave Note");
}

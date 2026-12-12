mod links;
#[cfg(target_os = "macos")]
mod platform;

use links::{Link, Links};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow};

#[derive(Default)]
struct Collection {
    links: Links,
    notice: Option<&'static str>,
}

type Store = Mutex<Collection>;

// 최초 화면이 구독하기 전에 들어온 알림도 첫 조회에서 전달한다.
#[tauri::command]
fn get_links(state: State<Store>) -> (Vec<Link>, Option<&'static str>) {
    let mut data = state.lock().unwrap();
    (data.links.list(), data.notice.take())
}

#[tauri::command]
fn remove_link(uri: String, state: State<Store>) {
    state.lock().unwrap().links.remove(&uri);
}

#[tauri::command]
fn clear_links(state: State<Store>) {
    *state.lock().unwrap() = Collection::default();
}

#[tauri::command]
fn copy_link(uri: String, state: State<Store>) -> Result<(), &'static str> {
    let text = state.lock().unwrap().links.text(Some(&uri))?;
    platform::copy(&text)
}

#[tauri::command]
fn copy_all(state: State<Store>) -> Result<(), &'static str> {
    let text = state.lock().unwrap().links.text(None)?;
    platform::copy(&text)
}

#[tauri::command]
fn set_always_on_top(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    window.set_always_on_top(enabled).map_err(|e| e.to_string())
}

fn receive(app: &AppHandle, urls: impl Iterator<Item = String>) {
    {
        let state = app.state::<Store>();
        let mut data = state.lock().unwrap();
        for uri in urls {
            if let Err(message) = data.links.add(uri) {
                data.notice = Some(message);
            }
        }
    }
    if let Err(e) = app.emit("links-changed", ()) {
        eprintln!("목록 변경 알림 실패: {e}");
    }
    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = platform::reveal(&window) {
            eprintln!("창 표시 실패: {e}");
        }
    }
}

fn main() {
    tauri::Builder::default()
        .manage(Store::default())
        .invoke_handler(tauri::generate_handler![
            get_links,
            remove_link,
            clear_links,
            copy_link,
            copy_all,
            set_always_on_top
        ])
        .setup(|app| {
            let window = app.get_webview_window("main").unwrap();
            if app
                .config()
                .identifier
                .starts_with("kr.hvy.magnetlink.dev.")
            {
                window.set_title("MagnetLink Dev")?;
                receive(
                    app.handle(),
                    std::env::args()
                        .skip(1)
                        .filter(|s| s.starts_with("magnet:")),
                );
            }
            platform::configure(&window)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("앱 초기화 실패")
        .run(|app, event| match event {
            RunEvent::Opened { urls } => receive(app, urls.into_iter().map(String::from)),
            RunEvent::WindowEvent {
                event: tauri::WindowEvent::Destroyed,
                ..
            } => app.exit(0),
            _ => {}
        });
}

use std::ffi::c_void;
use tauri::WebviewWindow;

extern "C" {
    fn configureWindow(window: *mut c_void);
    fn placeWindow(window: *mut c_void, initial: bool);
    fn copyText(bytes: *const u8, length: usize) -> bool;
    fn officialBuild() -> bool;
    fn logMessage(bytes: *const u8, length: usize);
}

// 메인 스레드에서 창이 살아 있는 동안만 AppKit에 포인터를 전달한다.
pub fn configure(window: &WebviewWindow) -> tauri::Result<()> {
    unsafe { configureWindow(window.ns_window()?) };
    window.show()
}

pub fn reveal(window: &WebviewWindow) -> tauri::Result<()> {
    unsafe { placeWindow(window.ns_window()?, false) };
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

pub fn copy(text: &str) -> Result<(), &'static str> {
    unsafe { copyText(text.as_ptr(), text.len()) }
        .then_some(())
        .ok_or("클립보드에 복사하지 못했습니다.")
}

// 릴리스 스크립트가 만든 공식 빌드인지 번들의 표시로 확인한다.
pub fn official_build() -> bool {
    unsafe { officialBuild() }
}

// 통합 로그에 한 줄을 남긴다.
pub fn log(text: &str) {
    unsafe { logMessage(text.as_ptr(), text.len()) }
}

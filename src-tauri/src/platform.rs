use std::ffi::c_void;
use tauri::WebviewWindow;

extern "C" {
    fn configureWindow(window: *mut c_void);
    fn placeWindow(window: *mut c_void, initial: bool);
    fn copyText(bytes: *const u8, length: usize) -> bool;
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

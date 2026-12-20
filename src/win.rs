//! Small Win32 helpers for the custom frameless window.
use serde_json::{json, Value};

#[cfg(target_os = "windows")]
mod imp {
    use super::*;

    #[link(name = "user32")]
    extern "system" {
        fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        fn IsZoomed(hwnd: isize) -> i32;
        fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn ReleaseCapture() -> i32;
        fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn SetForegroundWindow(hwnd: isize) -> i32;
    }

    const SW_MINIMIZE: i32 = 6;
    const SW_MAXIMIZE: i32 = 3;
    const SW_RESTORE: i32 = 9;
    const WM_CLOSE: u32 = 0x0010;
    const WM_NCLBUTTONDOWN: u32 = 0x00A1;
    const HTCAPTION: usize = 2;

    pub fn action(hwnd: isize, action: &str) -> Result<Value, String> {
        if hwnd == 0 {
            return Err("窗口尚未就绪".into());
        }
        match action {
            "minimize" => {
                unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
                Ok(json!({ "ok": true }))
            }
            "maximize" => {
                let zoomed = unsafe { IsZoomed(hwnd) } != 0;
                let maximized = if zoomed {
                    unsafe { ShowWindow(hwnd, SW_RESTORE) };
                    false
                } else {
                    unsafe { ShowWindow(hwnd, SW_MAXIMIZE) };
                    true
                };
                Ok(json!({ "maximized": maximized }))
            }
            "close" => {
                unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) };
                Ok(json!({ "ok": true }))
            }
            "drag" => {
                unsafe {
                    ReleaseCapture();
                    SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0);
                }
                Ok(json!({ "ok": true }))
            }
            "focus" => {
                unsafe { SetForegroundWindow(hwnd) };
                Ok(json!({ "ok": true }))
            }
            other => Err(format!("未知窗口操作: {other}")),
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;
    pub fn action(_hwnd: isize, action: &str) -> Result<Value, String> {
        Ok(json!({ "ok": true, "action": action }))
    }
}

pub use imp::action;

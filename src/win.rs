//! Small Win32 helpers for the custom frameless window.
use crate::fsapi::hide_console;
use serde_json::{json, Value};
use std::env;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use crate::state::UserEvent;
    use tao::event_loop::EventLoopProxy;

    #[link(name = "user32")]
    extern "system" {
        fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        fn IsZoomed(hwnd: isize) -> i32;
        fn ReleaseCapture() -> i32;
        fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn SetForegroundWindow(hwnd: isize) -> i32;
    }

    const SW_MINIMIZE: i32 = 6;
    const SW_MAXIMIZE: i32 = 3;
    const SW_RESTORE: i32 = 9;
    const WM_NCLBUTTONDOWN: u32 = 0x00A1;
    const HTCAPTION: usize = 2;

    // tao reports WM_CLOSE as CloseRequested but skips the earlier logoff
    // notification. Request an autosave without cancelling a Windows shutdown
    // or closing the app if another program later cancels the logoff.
    type SubclassProc = unsafe extern "system" fn(isize, u32, usize, isize, usize, usize) -> isize;

    #[link(name = "comctl32")]
    extern "system" {
        fn SetWindowSubclass(hwnd: isize, callback: SubclassProc, id: usize, data: usize) -> i32;
        fn RemoveWindowSubclass(hwnd: isize, callback: SubclassProc, id: usize) -> i32;
        fn DefSubclassProc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    }

    pub fn watch_session_end(hwnd: isize, proxy: EventLoopProxy<UserEvent>) -> std::io::Result<()> {
        let data = Box::into_raw(Box::new(proxy));
        // The subclass owns this pointer through WM_NCDESTROY on the UI thread.
        if unsafe { SetWindowSubclass(hwnd, session_proc, 1, data as usize) } == 0 {
            unsafe { drop(Box::from_raw(data)) };
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    unsafe extern "system" fn session_proc(
        hwnd: isize,
        msg: u32,
        wparam: usize,
        lparam: isize,
        id: usize,
        data: usize,
    ) -> isize {
        const WM_QUERYENDSESSION: u32 = 0x0011;
        const WM_NCDESTROY: u32 = 0x0082;
        let proxy = data as *mut EventLoopProxy<UserEvent>;
        if msg == WM_QUERYENDSESSION {
            let _ = (*proxy).send_event(UserEvent::Dispatch(json!({ "kind": "checkpoint" })));
        } else if msg == WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, session_proc, id);
            drop(Box::from_raw(proxy));
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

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
#[cfg(target_os = "windows")]
pub use imp::watch_session_end;

pub fn wait_until_exit(child: &mut Child, deadline: Instant) -> bool {
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => return false,
        }
    }
}

pub fn system_tool(name: &str) -> PathBuf {
    let windows = env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(windows).join("System32").join(name)
}

pub fn terminate_tree(pid: u32) {
    let mut cmd = Command::new(system_tool("taskkill.exe"));
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console(&mut cmd);
    if let Ok(mut killer) = cmd.spawn() {
        if !wait_until_exit(&mut killer, Instant::now() + Duration::from_secs(1)) {
            let _ = killer.kill();
            let _ = killer.wait();
        }
    }
}

//! Integrated terminal backed by ConPTY (via portable-pty). Output is forwarded to the
//! WebView as base64 chunks and rendered by xterm.js. Terminal commands are typed by the
//! user directly and do not pass through Claude's permission prompts.
use crate::state::{AppState, UserEvent};
use crate::win::terminate_tree;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

pub struct TerminalRuntime {
    pub pid: u32,
    pub master: Mutex<Box<dyn MasterPty + Send>>,
    pub writer: Mutex<Box<dyn Write + Send>>,
    pub killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pub closed: AtomicBool,
    exited: AtomicBool,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn valid_term_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn terminate(rt: &TerminalRuntime) {
    rt.closed.store(true, Ordering::SeqCst);
    if rt.exited.load(Ordering::SeqCst) {
        return;
    }
    if rt.pid != 0 {
        terminate_tree(rt.pid);
    }
    let _ = lock(&rt.killer).kill();
}

pub fn start(state: &AppState, args: &Value) -> Result<Value, String> {
    let id = args
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !valid_term_id(&id) {
        return Err("无效的终端 ID".into());
    }
    let cwd = crate::store::normalize_path(args.get("cwd").and_then(Value::as_str).unwrap_or(""));
    if cwd.is_empty() || !std::path::Path::new(&cwd).is_dir() {
        return Err("请先选择有效的工作区，再打开终端".into());
    }
    let cols = args
        .get("cols")
        .and_then(Value::as_u64)
        .unwrap_or(100)
        .clamp(30, 300) as u16;
    let rows = args
        .get("rows")
        .and_then(Value::as_u64)
        .unwrap_or(26)
        .clamp(6, 120) as u16;
    if let Some(old) = lock(&state.terminals).remove(&id) {
        terminate(&old);
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("无法创建终端会话: {e}"))?;
    let shell = "powershell.exe";
    let mut cmd = CommandBuilder::new(shell);
    cmd.args(["-NoLogo", "-NoProfile"]);
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("无法启动 PowerShell 终端: {e}"))?;
    drop(pair.slave);
    let pid = child.process_id().unwrap_or(0);
    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            let _ = child.kill();
            return Err(format!("无法读取终端输出: {e}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => {
            let _ = child.kill();
            return Err(format!("无法写入终端输入: {e}"));
        }
    };
    let killer = child.clone_killer();
    let rt = Arc::new(TerminalRuntime {
        pid,
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
        closed: AtomicBool::new(false),
        exited: AtomicBool::new(false),
    });
    lock(&state.terminals).insert(id.clone(), rt.clone());

    let proxy = state.proxy.clone();
    let tid = id.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = STANDARD.encode(&buf[..n]);
                    let _ = proxy.send_event(UserEvent::Dispatch(
                        json!({ "kind": "term", "termId": tid, "data": data }),
                    ));
                }
            }
        }
    });

    let proxy_wait = state.proxy.clone();
    let tid_wait = id.clone();
    let rt_wait = rt.clone();
    let terminals = state.terminals.clone();
    thread::spawn(move || {
        let status = child.wait();
        rt_wait.exited.store(true, Ordering::SeqCst);
        {
            // Forget the exited runtime so close/restart never taskkill a recycled PID.
            let mut map = lock(&terminals);
            if map
                .get(&tid_wait)
                .is_some_and(|cur| Arc::ptr_eq(cur, &rt_wait))
            {
                map.remove(&tid_wait);
            }
        }
        thread::sleep(std::time::Duration::from_millis(60));
        if rt_wait.closed.load(Ordering::SeqCst) {
            return;
        }
        let code = status
            .ok()
            .and_then(|s| s.exit_code().try_into().ok())
            .unwrap_or(-1);
        let _ = proxy_wait.send_event(UserEvent::Dispatch(
            json!({ "kind": "term_exit", "termId": tid_wait, "code": code }),
        ));
    });

    Ok(json!({ "ok": true, "pid": pid, "shell": "Windows PowerShell 5.1", "cwd": cwd }))
}

fn get_runtime(state: &AppState, args: &Value) -> Result<Arc<TerminalRuntime>, String> {
    let id = args.get("id").and_then(Value::as_str).unwrap_or("");
    lock(&state.terminals)
        .get(id)
        .cloned()
        .ok_or_else(|| "终端尚未启动".to_string())
}

pub fn write(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    if rt.exited.load(Ordering::SeqCst) {
        return Err("终端进程已退出，请重启终端".into());
    }
    let data = args.get("data").and_then(Value::as_str).unwrap_or("");
    if data.is_empty() {
        return Ok(json!({ "ok": true }));
    }
    let mut w = lock(&rt.writer);
    w.write_all(data.as_bytes())
        .and_then(|_| w.flush())
        .map_err(|e| format!("写入终端失败: {e}"))?;
    Ok(json!({ "ok": true }))
}

pub fn resize(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    if rt.exited.load(Ordering::SeqCst) {
        return Err("终端进程已退出，请重启终端".into());
    }
    let cols = args
        .get("cols")
        .and_then(Value::as_u64)
        .unwrap_or(100)
        .clamp(20, 400) as u16;
    let rows = args
        .get("rows")
        .and_then(Value::as_u64)
        .unwrap_or(26)
        .clamp(4, 200) as u16;
    let master = lock(&rt.master);
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("调整终端大小失败: {e}"))?;
    Ok(json!({ "ok": true }))
}

pub fn close(state: &AppState, args: &Value) -> Result<Value, String> {
    let id = args.get("id").and_then(Value::as_str).unwrap_or("");
    if let Some(rt) = lock(&state.terminals).remove(id) {
        terminate(&rt);
    }
    Ok(json!({ "ok": true }))
}

pub fn close_all(state: &AppState) {
    let list: Vec<Arc<TerminalRuntime>> = lock(&state.terminals).drain().map(|(_, v)| v).collect();
    for rt in list {
        terminate(&rt);
    }
}

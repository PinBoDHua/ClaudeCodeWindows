//! Claude Code Studio — a native Windows desktop cockpit for Claude Code.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod claude;
mod fsapi;
mod native;
mod search;
mod state;
mod terminal;
mod store;
mod win;

use serde_json::json;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon, WindowBuilder};
use wry::WebViewBuilder;

const APP_TITLE: &str = "Claude Code Studio";

/// Procedurally paints the app icon: a warm terracotta tile with an 8-ray spark.
fn make_icon() -> Icon {
    const N: usize = 64;
    const SS: usize = 3;
    let mut rgba = vec![0u8; N * N * 4];
    let c0 = [224.0f32, 122.0, 95.0];
    let c1 = [176.0f32, 78.0, 56.0];
    let cream = [255.0f32, 246.0, 234.0];
    let half = N as f32 / 2.0;
    let radius = 15.0f32;
    let margin = 2.0f32;
    let spokes: [(f32, f32); 8] = [
        (0.0, 22.0), (45.0, 16.5), (90.0, 22.0), (135.0, 16.5),
        (180.0, 22.0), (225.0, 16.5), (270.0, 22.0), (315.0, 16.5),
    ];
    let endpoints: Vec<(f32, f32)> = spokes.iter().map(|(deg, len)| {
        let r = deg.to_radians();
        (half + r.cos() * len, half + r.sin() * len)
    }).collect();
    let seg_dist = |px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32| -> f32 {
        let (vx, vy) = (bx - ax, by - ay);
        let (wx, wy) = (px - ax, py - ay);
        let t = ((wx * vx + wy * vy) / (vx * vx + vy * vy)).clamp(0.0, 1.0);
        let (dx, dy) = (px - (ax + t * vx), py - (ay + t * vy));
        (dx * dx + dy * dy).sqrt()
    };
    for y in 0..N {
        for x in 0..N {
            let mut acc = [0.0f32; 4];
            for sy in 0..SS {
                for sx in 0..SS {
                    let px = x as f32 + (sx as f32 + 0.5) / SS as f32;
                    let py = y as f32 + (sy as f32 + 0.5) / SS as f32;
                    // rounded-rect tile SDF
                    let qx = (px - half).abs() - (half - margin - radius);
                    let qy = (py - half).abs() - (half - margin - radius);
                    let outside = ((qx.max(0.0)).powi(2) + (qy.max(0.0)).powi(2)).sqrt() + qx.max(qy).min(0.0) - radius;
                    let tile_a = (0.75 - outside).clamp(0.0, 1.0);
                    let mx = (px / N as f32).clamp(0.0, 1.0);
                    let my = (py / N as f32).clamp(0.0, 1.0);
                    let t = (mx * 0.45 + my * 0.55).clamp(0.0, 1.0);
                    let mut col = [
                        c0[0] + (c1[0] - c0[0]) * t,
                        c0[1] + (c1[1] - c0[1]) * t,
                        c0[2] + (c1[2] - c0[2]) * t,
                        255.0 * tile_a,
                    ];
                    // subtle top-left highlight
                    let hl = ((1.0 - ((px - 16.0).powi(2) + (py - 12.0).powi(2)).sqrt() / 60.0).clamp(0.0, 1.0)) * 0.10;
                    col[0] = (col[0] + 255.0 * hl).min(255.0);
                    col[1] = (col[1] + 220.0 * hl).min(255.0);
                    col[2] = (col[2] + 190.0 * hl).min(255.0);
                    // spark rays
                    let mut dmin = 999.0f32;
                    for (ex, ey) in &endpoints {
                        dmin = dmin.min(seg_dist(px, py, half, half, *ex, *ey));
                    }
                    let ray_a = (2.35 - dmin).clamp(0.0, 1.0);
                    let core_a = (7.2 - ((px - half).powi(2) + (py - half).powi(2)).sqrt()).clamp(0.0, 1.0);
                    let spark_a = ray_a.max(core_a);
                    col[0] = col[0] * (1.0 - spark_a) + cream[0] * spark_a;
                    col[1] = col[1] * (1.0 - spark_a) + cream[1] * spark_a;
                    col[2] = col[2] * (1.0 - spark_a) + cream[2] * spark_a;
                    acc[0] += col[0] * col[3] / 255.0;
                    acc[1] += col[1] * col[3] / 255.0;
                    acc[2] += col[2] * col[3] / 255.0;
                    acc[3] += col[3];
                }
            }
            let n = (SS * SS) as f32;
            let a = acc[3] / n;
            let i = (y * N + x) * 4;
            if a > 0.0 {
                rgba[i] = (acc[0] / n * 255.0 / a).clamp(0.0, 255.0) as u8;
                rgba[i + 1] = (acc[1] / n * 255.0 / a).clamp(0.0, 255.0) as u8;
                rgba[i + 2] = (acc[2] / n * 255.0 / a).clamp(0.0, 255.0) as u8;
                rgba[i + 3] = a.clamp(0.0, 255.0) as u8;
            }
        }
    }
    Icon::from_rgba(rgba, N as u32, N as u32).expect("valid icon pixels")
}

fn build_html() -> String {
    let vendor = [
        include_str!("../ui/vendor/marked.js"),
        include_str!("../ui/vendor/purify.js"),
        include_str!("../ui/vendor/highlight.js"),
        include_str!("../ui/vendor/xterm.js"),
        include_str!("../ui/vendor/addon-fit.js"),
    ]
    .join("
");

    let app = [
        include_str!("../ui/js/util.js"),
        include_str!("../ui/js/state.js"),
        include_str!("../ui/js/claude.js"),
        include_str!("../ui/js/subagents.js"),
        include_str!("../ui/js/timeline.js"),
        include_str!("../ui/js/chrome.js"),
        include_str!("../ui/js/inspector.js"),
        include_str!("../ui/js/overlays.js"),
        include_str!("../ui/js/previews.js"),
        include_str!("../ui/js/safety.js"),
        include_str!("../ui/js/search.js"),
        include_str!("../ui/js/vault.js"),
        include_str!("../ui/js/terminal.js"),
        include_str!("../ui/js/palette.js"),
        include_str!("../ui/js/actions.js"),
        include_str!("../ui/js/app.js"),
    ]
    .join("
;
");
    // Guard against accidental premature </script> inside app code strings.
    let app = app.replace("</script", r"<\/script");
    let css = format!("{}
{}", include_str!("../ui/style.css"), include_str!("../ui/vendor/xterm.css"));
    include_str!("../ui/index.html")
        .replace("/*__CSS__*/", &css)
        .replace("/*__VENDOR__*/", &vendor)
        .replace("/*__APP__*/", &app)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let event_loop = EventLoopBuilder::<state::UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let install = claude::detect_install();
    let state = Arc::new(state::AppState::new(proxy, install));

    let window = WindowBuilder::new()
        .with_title(APP_TITLE)
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(960.0, 620.0))
        .with_decorations(false)
        .with_resizable(true)
        .with_window_icon(Some(make_icon()))
        .build(&event_loop)?;
    // Fit comfortably on smaller laptops (e.g. 1366x768) before centering.
    let mut target_w = 1440.0f64;
    let mut target_h = 900.0f64;
    if let Some(monitor) = window.primary_monitor() {
        let scale = monitor.scale_factor();
        let avail_w = monitor.size().width as f64 / scale;
        let avail_h = monitor.size().height as f64 / scale;
        target_w = (avail_w - 56.0).clamp(980.0, 1440.0);
        target_h = (avail_h - 92.0).clamp(630.0, 900.0);
    }
    window.set_inner_size(LogicalSize::new(target_w, target_h));
    #[cfg(target_os = "windows")]
    {
        use tao::platform::windows::WindowExtWindows;
        state.hwnd.store(window.hwnd(), Ordering::SeqCst);
    }
    if let Some(monitor) = window.primary_monitor() {
        let ms = monitor.size();
        let mp = monitor.position();
        let ws = window.outer_size();
        let x = mp.x + (ms.width as i32 - ws.width as i32) / 2;
        let y = mp.y + (ms.height as i32 - ws.height as i32) / 2;
        window.set_outer_position(PhysicalPosition::new(x.max(mp.x), y.max(mp.y)));
    }

    let html = build_html();
    let state_for_ipc = state.clone();
    let drop_proxy = state.proxy.clone();
    let webview = WebViewBuilder::new()
        .with_html(html)
        .with_devtools(true)
        .with_background_color((20, 19, 17, 255))
        .with_drag_drop_handler(move |event| {
            if let wry::DragDropEvent::Drop { paths, .. } = event {
                let files: Vec<String> = paths.into_iter().filter(|p| p.is_file()).map(|p| p.to_string_lossy().to_string()).collect();
                if !files.is_empty() {
                    let _ = drop_proxy.send_event(state::UserEvent::Dispatch(json!({ "kind": "drop", "paths": files })));
                }
            }
            true
        })
        .with_ipc_handler(move |req| {
            state::handle_ipc(&state_for_ipc, req.body());
        })
        .build(&window)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                claude::shutdown_all(&state);
                terminal::close_all(&state);
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent { event: WindowEvent::Resized(_), .. } => {
                let max = window.is_maximized();
                let payload = json!({ "kind": "window", "maximized": max });
                let _ = webview.evaluate_script(&format!("window.__ccsDispatch && window.__ccsDispatch({payload});"));
            }
            Event::UserEvent(state::UserEvent::Dispatch(payload)) => {
                if payload.get("kind").and_then(serde_json::Value::as_str) == Some("claude")
                    && payload.pointer("/event/type").and_then(serde_json::Value::as_str) == Some("__process_exit")
                {
                    let sid = payload.get("sessionId").and_then(serde_json::Value::as_str).unwrap_or("");
                    let pid = payload.pointer("/event/pid").and_then(serde_json::Value::as_u64).unwrap_or(0) as u32;
                    if !sid.is_empty() && pid != 0 { claude::cleanup_runtime_after_exit(&state, sid, pid); }
                }
                let js = format!("window.__ccsDispatch && window.__ccsDispatch({payload});");
                let _ = webview.evaluate_script(&js);
            }
            Event::UserEvent(state::UserEvent::Zoom(factor)) => {
                let _ = webview.zoom(factor);
            }
            _ => {}
        }
    });
}

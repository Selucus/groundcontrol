//! Ground Control menu-bar tray (design doc §13).
//!
//! A thin client: all state comes from core over HTTP + WebSocket (§11). Everything runs in
//! Rust so the tray works with no webview window. Debug logging: GROUNDCONTROL_TRAY_DEBUG=1.

mod config;
mod model;

use futures_util::{SinkExt, StreamExt};
use model::{build_model, Look, Node, State, TrayModel, WsMessage};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager, RunEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Message};

const TRAY_ID: &str = "groundcontrol";
const RETRY_EVERY: Duration = Duration::from_secs(3);
const RESYNC_EVERY: Duration = Duration::from_secs(30);
const NOTIFY_WINDOW: Duration = Duration::from_secs(3600);

static ICON_TEMPLATE: &[u8] = include_bytes!("../icons/tray/tray-template.png");
static ICON_DIM: &[u8] = include_bytes!("../icons/tray/tray-dim.png");
static ICON_RED: &[u8] = include_bytes!("../icons/tray/tray-red.png");

pub fn debug_enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        std::env::var("GROUNDCONTROL_TRAY_DEBUG")
            .map(|v| !v.is_empty() && v != "0" && v != "false")
            .unwrap_or(false)
    })
}

#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => {
        if $crate::debug_enabled() {
            println!("[groundcontrol-tray] {}", format!($($arg)*));
        }
    };
}

struct Shared {
    state: Mutex<State>,
    /// Signals the renderer that state changed.
    render: Notify,
    /// Cuts the reconnect wait short ("Retry connection", after starting core).
    wake: Notify,
    http: reqwest::Client,
    last_model: Mutex<Option<TrayModel>>,
    notified: Mutex<HashMap<(String, String), Instant>>,
    max_projects: usize,
    target: Mutex<config::CoreTarget>,
}

type Ctx = Arc<Shared>;

fn ctx(app: &AppHandle) -> Ctx {
    app.state::<Ctx>().inner().clone()
}

// ------------------------------------------------------------------------------------------
// HTTP

async fn api(
    c: &Ctx,
    method: reqwest::Method,
    path: &str,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let target = c.target.lock().unwrap().clone();
    let token = target.token.clone().ok_or("no API token")?;
    let mut req = c
        .http
        .request(method.clone(), target.api(path))
        .timeout(timeout)
        .bearer_auth(token)
        .header("x-groundcontrol-source", "tray");
    if method == reqwest::Method::POST {
        req = req.json(&serde_json::json!({}));
    }
    let res = req.send().await.map_err(|e| {
        if e.is_connect() {
            format!("can't reach core at {}", target.origin)
        } else {
            e.to_string()
        }
    })?;
    let status = res.status();
    let text = res.text().await.map_err(|e| e.to_string())?;
    let body: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| if text.is_empty() { status.to_string() } else { text.clone() });
        return Err(format!("HTTP {}: {msg}", status.as_u16()));
    }
    log!("{method} {path} → {}", status.as_u16());
    Ok(body)
}

async fn get<T: serde::de::DeserializeOwned>(c: &Ctx, path: &str) -> Result<T, String> {
    let v = api(c, reqwest::Method::GET, path, Duration::from_secs(10)).await?;
    serde_json::from_value(v).map_err(|e| format!("bad response from {path}: {e}"))
}

async fn post(c: &Ctx, path: &str, timeout: Duration) -> Result<serde_json::Value, String> {
    api(c, reqwest::Method::POST, path, timeout).await
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

async fn refresh_projects(c: &Ctx) -> Result<(), String> {
    let r: model::ProjectsResponse = get(c, "/projects").await?;
    log!(
        "fetched {} projects (totals: running={}, mem={})",
        r.projects.len(),
        r.totals.running,
        model::fmt_mem(r.totals.mem)
    );
    c.state.lock().unwrap().set_projects(r.projects);
    c.render.notify_one();
    Ok(())
}

async fn refresh_profiles(c: &Ctx) -> Result<(), String> {
    let r: model::ProfilesResponse = get(c, "/profiles").await?;
    log!("fetched {} profiles (active: {:?})", r.profiles.len(), r.active);
    {
        let mut s = c.state.lock().unwrap();
        s.profiles = r.profiles.into_iter().map(|p| p.name).collect();
        s.active_profile = r.active;
    }
    c.render.notify_one();
    Ok(())
}

// ------------------------------------------------------------------------------------------
// Connection loop

async fn connection_loop(app: AppHandle) {
    let c = ctx(&app);
    loop {
        let tf = config::tray_file();
        let target = config::resolve_target(&tf);
        c.state.lock().unwrap().origin = target.origin.clone();
        *c.target.lock().unwrap() = target.clone();

        let err = match session(&app, &c, &target).await {
            Ok(()) => "connection closed".to_string(),
            Err(e) => e,
        };
        let was_connected = {
            let mut s = c.state.lock().unwrap();
            let was = s.connected;
            s.connected = false;
            s.last_error = Some(err.clone());
            was
        };
        if was_connected {
            log!("disconnected from core: {err}");
        } else {
            log!("core unreachable: {err}; retrying in {}s", RETRY_EVERY.as_secs());
        }
        c.render.notify_one();
        tokio::select! {
            _ = tokio::time::sleep(RETRY_EVERY) => {}
            _ = c.wake.notified() => {}
        }
    }
}

async fn session(app: &AppHandle, c: &Ctx, target: &config::CoreTarget) -> Result<(), String> {
    let token = target.token.clone().ok_or_else(|| {
        format!(
            "no token in {} (set GROUNDCONTROL_TOKEN)",
            config::config_dir().join("token").display()
        )
    })?;
    let health: model::Health = get(c, "/health").await?;
    log!(
        "connected to core {} at {} (dashboard {})",
        health.version,
        target.origin,
        health.dashboard_url
    );
    {
        let mut s = c.state.lock().unwrap();
        s.dashboard_url = Some(health.dashboard_url.clone()).filter(|u| !u.is_empty());
        s.active_profile = health.active_profile.clone();
    }
    refresh_projects(c).await?;
    if let Err(e) = refresh_profiles(c).await {
        log!("profiles unavailable: {e}");
    }
    {
        let mut s = c.state.lock().unwrap();
        s.connected = true;
        s.core_starting = false;
        s.last_error = None;
    }
    c.render.notify_one();

    let mut req = target
        .ws_url()
        .into_client_request()
        .map_err(|e| e.to_string())?;
    let h = req.headers_mut();
    h.insert("x-groundcontrol-source", HeaderValue::from_static("tray"));
    if let Ok(v) = HeaderValue::from_str(&format!("Bearer {token}")) {
        h.insert("authorization", v);
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(req)
        .await
        .map_err(|e| format!("websocket: {e}"))?;
    let sub = serde_json::json!({ "subscribe": ["status", "metrics", "events", "profile", "health"] });
    ws.send(Message::Text(sub.to_string().into()))
        .await
        .map_err(|e| format!("websocket: {e}"))?;
    log!("websocket subscribed");

    let mut resync = tokio::time::interval(RESYNC_EVERY);
    resync.tick().await;
    loop {
        tokio::select! {
            msg = ws.next() => match msg {
                Some(Ok(Message::Text(t))) => handle_ws(app, c, t.as_str()),
                Some(Ok(Message::Close(_))) | None => return Err("websocket closed".into()),
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(format!("websocket: {e}")),
            },
            _ = resync.tick() => {
                // Belt and braces: re-fetch in case a WS message was missed, and detect a dead core.
                refresh_projects(c).await?;
            }
        }
    }
}

fn handle_ws(app: &AppHandle, c: &Ctx, text: &str) {
    let msg: WsMessage = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(e) => {
            log!("ignoring ws message ({e}): {}", text.chars().take(200).collect::<String>());
            return;
        }
    };
    match msg {
        WsMessage::Status { project } => {
            log!("ws status {} → {}", project.id, project.status);
            c.state
                .lock()
                .unwrap()
                .projects
                .insert(project.id.clone(), project);
        }
        WsMessage::Removed { project_id } => {
            c.state.lock().unwrap().projects.remove(&project_id);
        }
        WsMessage::Metrics { data } => {
            let mut s = c.state.lock().unwrap();
            for m in data {
                if let Some(p) = s.projects.get_mut(&m.project_id) {
                    p.mem = Some(m.mem);
                    p.cpu = Some(m.cpu);
                }
            }
            // Don't rebuild the menu for metrics alone (they tick every few seconds and would
            // churn the native menu); the new totals show up with the next real change or the
            // periodic resync.
            return;
        }
        WsMessage::Event { event } => {
            log!("ws event {} ({:?})", event.kind, event.project_id);
            on_event(app, c, &event);
            return;
        }
        WsMessage::Health { health } => {
            let mut s = c.state.lock().unwrap();
            if !health.dashboard_url.is_empty() {
                s.dashboard_url = Some(health.dashboard_url);
            }
        }
        WsMessage::Profile { active } => {
            log!("ws profile → {active:?}");
            c.state.lock().unwrap().active_profile = active;
            let c2 = c.clone();
            tauri::async_runtime::spawn(async move {
                let _ = refresh_profiles(&c2).await;
            });
        }
        WsMessage::Other => return,
    }
    c.render.notify_one();
}

// ------------------------------------------------------------------------------------------
// Notifications

fn on_event(app: &AppHandle, c: &Ctx, ev: &model::EventRecord) {
    let kind = match ev.kind.as_str() {
        "crash" => "crash",
        k => match k.strip_prefix("notify:") {
            Some(k) => k,
            None => return,
        },
    };
    let raw_crash = ev.kind == "crash";
    let pid = ev.project_id.clone().unwrap_or_default();
    let name = c
        .state
        .lock()
        .unwrap()
        .projects
        .get(&pid)
        .map(|p| p.name.clone())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| if pid.is_empty() { "Ground Control".into() } else { pid.clone() });
    let field = |k: &str| {
        ev.payload
            .as_ref()
            .and_then(|p| p.get(k))
            .and_then(|v| v.as_str())
            .map(str::to_string)
    };
    let title = field("title").unwrap_or_else(|| match kind {
        "crash" => format!("{name} crashed"),
        "idle" => format!("{name} is idle"),
        "conflict" => format!("{name}: port conflict"),
        "memory" => format!("{name} is using a lot of memory"),
        "unhealthy" => format!("{name} is unhealthy"),
        other => format!("{name}: {other}"),
    });
    let body = field("body")
        .or_else(|| field("message"))
        .or_else(|| field("error"))
        .or_else(|| {
            ev.payload
                .as_ref()
                .and_then(|p| p.get("exitCode"))
                .and_then(|v| v.as_i64())
                .map(|code| format!("Exited with code {code}"))
        })
        .unwrap_or_default();
    let key = (pid, kind.to_string());

    if raw_crash {
        // Core usually follows a raw "crash" with a worded "notify:crash"; give that one a moment
        // to arrive so it wins the rate-limit slot, and only fall back to this one if it doesn't.
        let (app, c) = (app.clone(), c.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            notify_limited(&app, &c, key, &title, &body);
        });
    } else {
        notify_limited(app, c, key, &title, &body);
    }
}

/// One notification per project per event type per hour.
fn notify_limited(app: &AppHandle, c: &Ctx, key: (String, String), title: &str, body: &str) {
    {
        let mut sent = c.notified.lock().unwrap();
        if let Some(at) = sent.get(&key) {
            if at.elapsed() < NOTIFY_WINDOW {
                log!("notification rate-limited: {} for {}", key.1, key.0);
                return;
            }
        }
        sent.insert(key, Instant::now());
    }
    notify(app, title, body);
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    log!("notification: {title} — {body}");
    let mut n = app.notification().builder().title(title);
    if !body.is_empty() {
        n = n.body(body);
    }
    if let Err(e) = n.show() {
        log!("notification failed: {e}");
    }
}

// ------------------------------------------------------------------------------------------
// Rendering

async fn render_loop(app: AppHandle) {
    let c = ctx(&app);
    loop {
        c.render.notified().await;
        // Debounce bursts (a profile switch sends many status messages).
        tokio::time::sleep(Duration::from_millis(120)).await;
        let model = {
            let s = c.state.lock().unwrap();
            build_model(&s, c.max_projects, model::now_ms())
        };
        {
            let mut last = c.last_model.lock().unwrap();
            if last.as_ref() == Some(&model) {
                continue;
            }
            *last = Some(model.clone());
        }
        if debug_enabled() {
            log!("menu rebuilt:\n{}", model::render_text(&model));
        }
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(e) = apply_model(&app2, &model) {
                log!("failed to apply menu: {e}");
            }
        });
    }
}

fn icon_for(look: Look) -> (Image<'static>, bool) {
    let (bytes, template) = match look {
        Look::Normal => (ICON_TEMPLATE, true),
        Look::Crashed => (ICON_RED, false),
        Look::Unreachable => (ICON_DIM, true),
    };
    (Image::from_bytes(bytes).expect("bundled tray icon"), template)
}

fn apply_model(app: &AppHandle, model: &TrayModel) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };
    let menu = build_menu(app, &model.menu)?;
    tray.set_menu(Some(menu))?;
    set_look(&tray, model.look, &model.title)
}

fn set_look(tray: &TrayIcon, look: Look, title: &str) -> tauri::Result<()> {
    let (img, template) = icon_for(look);
    if template {
        tray.set_icon_templated(Some(img))?;
    } else {
        tray.set_icon(Some(img))?;
    }
    tray.set_title(Some(title))?;
    tray.set_tooltip(Some(match look {
        Look::Unreachable => "Ground Control — core not running".to_string(),
        _ => format!("Ground Control — {title} running"),
    }))
}

fn build_items(
    app: &AppHandle,
    nodes: &[Node],
    counter: &mut usize,
) -> tauri::Result<Vec<Box<dyn IsMenuItem<Wry>>>> {
    let mut out: Vec<Box<dyn IsMenuItem<Wry>>> = Vec::with_capacity(nodes.len());
    for n in nodes {
        *counter += 1;
        match n {
            Node::Item {
                id,
                label,
                enabled,
                accel,
            } => {
                let id = if id.is_empty() {
                    format!("_static{counter}")
                } else {
                    id.clone()
                };
                out.push(Box::new(MenuItem::with_id(
                    app,
                    id,
                    label,
                    *enabled,
                    accel.as_deref(),
                )?));
            }
            Node::Check { id, label, checked } => {
                out.push(Box::new(CheckMenuItem::with_id(
                    app,
                    id.clone(),
                    label,
                    true,
                    *checked,
                    None::<&str>,
                )?));
            }
            Node::Sep => out.push(Box::new(PredefinedMenuItem::separator(app)?)),
            Node::Sub { label, children } => {
                let items = build_items(app, children, counter)?;
                let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|b| b.as_ref()).collect();
                out.push(Box::new(Submenu::with_items(app, label, true, &refs)?));
            }
        }
    }
    Ok(out)
}

fn build_menu(app: &AppHandle, nodes: &[Node]) -> tauri::Result<Menu<Wry>> {
    let mut counter = 0;
    let items = build_items(app, nodes, &mut counter)?;
    let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|b| b.as_ref()).collect();
    Menu::with_items(app, &refs)
}

// ------------------------------------------------------------------------------------------
// Menu actions

fn open_url(app: &AppHandle, url: &str) {
    log!("open {url}");
    if let Err(e) = app.opener().open_url(url, None::<&str>) {
        log!("open failed: {e}");
    }
}

fn open_dashboard(app: &AppHandle) {
    let url = ctx(app).state.lock().unwrap().dashboard();
    open_url(app, &url);
}

/// Run a POST in the background; on failure, show a notification.
fn spawn_post(app: &AppHandle, path: String, what: String, timeout: Duration) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let c = ctx(&app);
        match post(&c, &path, timeout).await {
            Ok(v) => {
                if path == "/scan" {
                    let added = v.get("added").and_then(|a| a.as_array()).map_or(0, Vec::len);
                    notify(
                        &app,
                        "Rescan complete",
                        &match added {
                            0 => "No new projects found".to_string(),
                            1 => "1 new project — open the dashboard to enable it".to_string(),
                            n => format!("{n} new projects — open the dashboard to enable them"),
                        },
                    );
                }
            }
            Err(e) => notify(&app, &format!("Couldn't {what}"), &e),
        }
        let _ = refresh_projects(&c).await;
        if path.starts_with("/profiles") {
            let _ = refresh_profiles(&c).await;
        }
    });
}

fn on_menu(app: &AppHandle, id: &str) {
    log!("menu click: {id}");
    let c = ctx(app);
    // Check items toggle themselves natively; force the next render to rebuild the menu so it
    // always reflects core's state rather than the click.
    *c.last_model.lock().unwrap() = None;
    c.render.notify_one();

    const SHORT: Duration = Duration::from_secs(15);
    const LONG: Duration = Duration::from_secs(180);
    if let Some(rest) = id.strip_prefix("p:") {
        let Some((action, pid)) = rest.split_once(':') else {
            return;
        };
        let (name, url) = {
            let s = c.state.lock().unwrap();
            let p = s.projects.get(pid);
            (
                p.map(|p| p.name.clone()).unwrap_or_else(|| pid.to_string()),
                p.and_then(|p| p.open_url().map(str::to_string)),
            )
        };
        let path = |verb: &str| format!("/projects/{}/{verb}", enc(pid));
        match action {
            "open" => {
                if let Some(u) = url {
                    open_url(app, &u)
                }
            }
            "logs" => {
                let u = c.state.lock().unwrap().logs_url(pid);
                open_url(app, &u);
            }
            "start" => spawn_post(app, path("start"), format!("start {name}"), LONG),
            "stop" => spawn_post(app, path("stop"), format!("stop {name}"), SHORT * 4),
            "restart" => spawn_post(app, path("restart"), format!("restart {name}"), LONG),
            _ => {}
        }
        return;
    }
    if let Some(name) = id.strip_prefix("profile:") {
        spawn_post(
            app,
            format!("/profiles/{}/activate", enc(name)),
            format!("activate profile {name}"),
            LONG,
        );
        return;
    }
    match id {
        "profile-none" => spawn_post(
            app,
            "/profiles/deactivate".into(),
            "deactivate the profile".into(),
            LONG,
        ),
        "stop-idle" => spawn_post(
            app,
            "/actions/stop-idle".into(),
            "stop idle servers".into(),
            SHORT * 4,
        ),
        "start-autostart" => spawn_post(
            app,
            "/actions/start-autostart".into(),
            "start autostart projects".into(),
            LONG,
        ),
        "rescan" => spawn_post(app, "/scan".into(), "rescan projects".into(), SHORT * 4),
        "dashboard" | "more" => open_dashboard(app),
        "autostart-toggle" => toggle_autostart(app),
        "core-start" => start_core(app),
        "retry" => c.wake.notify_one(),
        "quit" => {
            log!("quit");
            app.exit(0);
        }
        _ => {}
    }
}

fn toggle_autostart(app: &AppHandle) {
    let al = app.autolaunch();
    let on = al.is_enabled().unwrap_or(false);
    let res = if on { al.disable() } else { al.enable() };
    if let Err(e) = res {
        notify(app, "Couldn't change Launch at login", &e.to_string());
    }
    let now = al.is_enabled().unwrap_or(false);
    log!("launch at login: {now}");
    let c = ctx(app);
    c.state.lock().unwrap().autostart_enabled = now;
    c.render.notify_one();
}

/// The user's login-shell PATH lookup, since GUI apps don't inherit it.
fn login_shell_which(bin: &str) -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = std::process::Command::new(shell)
        .args(["-lc", &format!("command -v {bin}")])
        .output()
        .ok()?;
    let p = String::from_utf8_lossy(&out.stdout)
        .lines()
        .last()?
        .trim()
        .to_string();
    (out.status.success() && p.starts_with('/')).then_some(p)
}

fn start_core(app: &AppHandle) {
    let c = ctx(app);
    c.state.lock().unwrap().core_starting = true;
    c.render.notify_one();
    let app = app.clone();
    std::thread::spawn(move || {
        let tf = config::tray_file();
        let mut cmd = match (config::find_repo(&tf), login_shell_which("node")) {
            (Some(repo), Some(node)) => {
                let cli = config::cli_entry(&repo);
                log!("starting core: {node} {} core start", cli.display());
                let mut cmd = std::process::Command::new(node);
                cmd.arg(cli).args(["core", "start"]).current_dir(repo);
                cmd
            }
            (repo, node) => {
                log!(
                    "starting core via login shell `groundcontrol core start` (repo: {repo:?}, node: {node:?})"
                );
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
                let mut cmd = std::process::Command::new(shell);
                cmd.args(["-lc", "groundcontrol core start"]);
                cmd
            }
        };
        let res = cmd.stdin(std::process::Stdio::null()).output();
        let c = ctx(&app);
        match res {
            Ok(out) if out.status.success() => {
                log!("core start: {}", String::from_utf8_lossy(&out.stdout).trim());
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr);
                let err = if err.trim().is_empty() {
                    String::from_utf8_lossy(&out.stdout).to_string()
                } else {
                    err.to_string()
                };
                let tail: String = err.trim().lines().last().unwrap_or("").to_string();
                log!("core start failed ({}): {err}", out.status);
                notify(&app, "Couldn't start Ground Control core", &tail);
                c.state.lock().unwrap().core_starting = false;
            }
            Err(e) => {
                notify(&app, "Couldn't start Ground Control core", &e.to_string());
                c.state.lock().unwrap().core_starting = false;
            }
        }
        c.render.notify_one();
        c.wake.notify_one();
    });
}

/// Testing aid: with GROUNDCONTROL_TRAY_DEBUG=1, GROUNDCONTROL_TRAY_DEBUG_CLICKS="p:stop:blog,profile:side"
/// fires those menu ids at startup, 2s apart (after an initial GROUNDCONTROL_TRAY_DEBUG_CLICKS_DELAY
/// seconds, default 3).
fn debug_clicks(app: &AppHandle) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    let Ok(ids) = std::env::var("GROUNDCONTROL_TRAY_DEBUG_CLICKS") else {
        return;
    };
    if !debug_enabled() {
        return;
    }
    let app = app.clone();
    let delay: u64 = std::env::var("GROUNDCONTROL_TRAY_DEBUG_CLICKS_DELAY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3);
    ONCE.call_once(move || {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(delay)).await;
            for id in ids.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                tokio::time::sleep(Duration::from_secs(2)).await;
                log!("debug click: {id}");
                let (app2, id) = (app.clone(), id.to_string());
                let _ = app.run_on_main_thread(move || on_menu(&app2, &id));
            }
        });
    });
}

// ------------------------------------------------------------------------------------------
// Setup

fn first_run_autostart(app: &AppHandle) {
    let al = app.autolaunch();
    if std::env::var_os("GROUNDCONTROL_TRAY_NO_AUTOSTART").is_none() {
        if let Ok(dir) = app.path().app_data_dir() {
            let marker = dir.join("first-run-done");
            if !marker.exists() {
                match al.enable() {
                    Ok(()) => log!("first run: enabled launch at login"),
                    Err(e) => log!("first run: couldn't enable launch at login: {e}"),
                }
                let _ = std::fs::create_dir_all(&dir);
                let _ = std::fs::write(&marker, b"1");
            }
        }
    }
    let on = al.is_enabled().unwrap_or(false);
    ctx(app).state.lock().unwrap().autostart_enabled = on;
}

fn register_shortcut(app: &AppHandle) {
    let tf = config::tray_file();
    let Some(sc) = config::shortcut(&tf) else {
        log!("global shortcut disabled");
        return;
    };
    match app.global_shortcut().register(sc.as_str()) {
        Ok(()) => log!("global shortcut {sc} → open dashboard"),
        Err(e) => log!("couldn't register global shortcut {sc}: {e}"),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let tf = config::tray_file();
    let target = config::resolve_target(&tf);
    let shared: Ctx = Arc::new(Shared {
        state: Mutex::new(State {
            origin: target.origin.clone(),
            ..Default::default()
        }),
        render: Notify::new(),
        wake: Notify::new(),
        http: reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(3))
            .build()
            .expect("http client"),
        last_model: Mutex::new(None),
        notified: Mutex::new(HashMap::new()),
        max_projects: config::max_projects(&tf),
        target: Mutex::new(target),
    });

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        log!("global shortcut pressed");
                        open_dashboard(app);
                    }
                })
                .build(),
        )
        .manage(shared)
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let handle = app.handle().clone();
            let initial = {
                let c = ctx(&handle);
                let s = c.state.lock().unwrap();
                build_model(&s, c.max_projects, model::now_ms())
            };
            let (icon, template) = icon_for(initial.look);
            let builder = TrayIconBuilder::with_id(TRAY_ID);
            let builder = if template {
                builder.icon_templated(icon)
            } else {
                builder.icon(icon)
            };
            builder
                .title(&initial.title)
                .tooltip("Ground Control")
                .menu(&build_menu(&handle, &initial.menu)?)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
                .build(app)?;
            *ctx(&handle).last_model.lock().unwrap() = Some(initial);
            log!("tray created");

            first_run_autostart(&handle);
            register_shortcut(&handle);
            debug_clicks(&handle);
            ctx(&handle).render.notify_one();

            tauri::async_runtime::spawn(render_loop(handle.clone()));
            tauri::async_runtime::spawn(connection_loop(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Ground Control tray");

    app.run(|_app, event| {
        // No windows: keep running until "Quit tray".
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() {
                api.prevent_exit();
            }
        }
    });
}

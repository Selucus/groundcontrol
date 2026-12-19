//! API types (a lenient subset of @groundcontrol/shared's api.ts), the tray's state, and the pure
//! function that turns state into a menu description. Kept free of Tauri types so it can be
//! unit-tested and diffed cheaply: the native menu is only rebuilt when the model changes.

use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub registry_status: String,
    pub runnable: bool,
    pub hidden: bool,
    pub status: String,
    pub primary_port: Option<u16>,
    pub assigned_port: Option<u16>,
    pub url: Option<String>,
    pub direct_url: Option<String>,
    pub mem: Option<f64>,
    pub cpu: Option<f64>,
    pub idle: bool,
    pub last_active_at: Option<f64>,
}

impl Project {
    /// Shown in the tray at all: enabled, runnable, not hidden.
    pub fn listed(&self) -> bool {
        self.registry_status == "enabled" && self.runnable && !self.hidden
    }
    /// Has a live process (counts as "running" in the header).
    pub fn active(&self) -> bool {
        matches!(
            self.status.as_str(),
            "running" | "starting" | "unhealthy" | "restarting" | "stopping"
        )
    }
    pub fn crashed(&self) -> bool {
        self.status == "crashed"
    }
    pub fn port(&self) -> Option<u16> {
        self.primary_port.or(self.assigned_port)
    }
    pub fn open_url(&self) -> Option<&str> {
        self.url.as_deref().or(self.direct_url.as_deref())
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Totals {
    pub running: u32,
    pub mem: f64,
    pub cpu: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ProjectsResponse {
    pub projects: Vec<Project>,
    pub totals: Totals,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Profile {
    pub name: String,
    pub active: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ProfilesResponse {
    pub profiles: Vec<Profile>,
    pub active: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Health {
    pub ok: bool,
    pub version: String,
    pub dashboard_url: String,
    pub active_profile: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EventRecord {
    #[serde(rename = "type")]
    pub kind: String,
    pub project_id: Option<String>,
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MetricSample {
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub cpu: f64,
    pub mem: f64,
}

/// WsServerMessage from api.ts. Unknown types (logs, discovery…) are ignored.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WsMessage {
    Status { project: Project },
    Removed {
        #[serde(rename = "projectId")]
        project_id: String,
    },
    Metrics { data: Vec<MetricSample> },
    Event { event: EventRecord },
    Health { health: Health },
    Profile { active: Option<String> },
    #[serde(other)]
    Other,
}

// ---------------------------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct State {
    pub connected: bool,
    /// "Start Ground Control core" was clicked and we're waiting for core to come up.
    pub core_starting: bool,
    /// Why the last connection attempt failed (shown in the menu).
    pub last_error: Option<String>,
    pub projects: BTreeMap<String, Project>,
    pub profiles: Vec<String>,
    pub active_profile: Option<String>,
    pub dashboard_url: Option<String>,
    pub autostart_enabled: bool,
    /// Fallback dashboard when /health hasn't told us one.
    pub origin: String,
}

impl State {
    pub fn dashboard(&self) -> String {
        self.dashboard_url
            .clone()
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| format!("{}/", self.origin))
    }

    pub fn logs_url(&self, id: &str) -> String {
        let d = self.dashboard();
        let base = d.split('#').next().unwrap_or(&d).to_string();
        format!("{base}#/logs/{id}")
    }

    pub fn set_projects(&mut self, list: Vec<Project>) {
        self.projects = list.into_iter().map(|p| (p.id.clone(), p)).collect();
    }

    pub fn idle_running(&self) -> usize {
        self.projects
            .values()
            .filter(|p| p.listed() && p.active() && p.idle)
            .count()
    }
}

// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Node {
    Item {
        id: String,
        label: String,
        enabled: bool,
        accel: Option<String>,
    },
    Check {
        id: String,
        label: String,
        checked: bool,
    },
    Sep,
    Sub {
        label: String,
        children: Vec<Node>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Normal,
    Crashed,
    Unreachable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayModel {
    pub look: Look,
    pub title: String,
    pub menu: Vec<Node>,
}

fn item(id: impl Into<String>, label: impl Into<String>) -> Node {
    Node::Item {
        id: id.into(),
        label: label.into(),
        enabled: true,
        accel: None,
    }
}
fn disabled(label: impl Into<String>) -> Node {
    Node::Item {
        id: String::new(),
        label: label.into(),
        enabled: false,
        accel: None,
    }
}
fn item_if(id: impl Into<String>, label: impl Into<String>, enabled: bool) -> Node {
    Node::Item {
        id: id.into(),
        label: label.into(),
        enabled,
        accel: None,
    }
}

pub fn fmt_mem(bytes: f64) -> String {
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    if bytes >= GB {
        format!("{:.1} GB", bytes / GB)
    } else {
        // Round to 10 MB so per-second metrics jitter doesn't rebuild the menu constantly.
        format!("{:.0} MB", ((bytes / MB) / 10.0).round().max(0.0) * 10.0)
    }
}

pub fn fmt_ago(ms: f64) -> String {
    let s = (ms / 1000.0).max(0.0) as u64;
    match s {
        0..=3599 => format!("{}m", (s / 60).max(1)),
        3600..=86_399 => format!("{}h", s / 3600),
        _ => format!("{}d", s / 86_400),
    }
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

fn project_label(p: &Project, now: f64) -> String {
    let dot = if p.crashed() {
        "✕"
    } else if p.status == "running" || p.status == "unhealthy" {
        "●"
    } else if p.active() {
        "◐"
    } else {
        "○"
    };
    let mut s = format!("{dot} {}", p.id);
    if p.active() {
        if let Some(port) = p.port() {
            s.push_str(&format!("  :{port}"));
        }
    }
    if p.status == "unhealthy" {
        s.push_str("  (unhealthy)");
    }
    if p.idle {
        match p.last_active_at {
            Some(t) => s.push_str(&format!("  (idle {})", fmt_ago(now - t))),
            None => s.push_str("  (idle)"),
        }
    }
    s
}

fn project_node(p: &Project, now: f64) -> Node {
    let id = &p.id;
    let mut children = vec![
        item_if(format!("p:open:{id}"), "Open", p.open_url().is_some()),
        item(format!("p:logs:{id}"), "Logs"),
        Node::Sep,
    ];
    if p.active() {
        children.push(item(format!("p:stop:{id}"), "Stop"));
    } else {
        children.push(item(format!("p:start:{id}"), "Start"));
    }
    children.push(item_if(format!("p:restart:{id}"), "Restart", p.active()));
    Node::Sub {
        label: project_label(p, now),
        children,
    }
}

/// Sort: running (any live state) first, then crashed, then the rest; alphabetical within.
pub fn sorted_projects(state: &State) -> Vec<&Project> {
    let mut v: Vec<&Project> = state.projects.values().filter(|p| p.listed()).collect();
    v.sort_by_key(|p| {
        let rank = if p.active() {
            0
        } else if p.crashed() {
            1
        } else {
            2
        };
        (rank, p.id.clone(), p.id.clone())
    });
    v
}

pub fn build_model(state: &State, max_projects: usize, now: f64) -> TrayModel {
    let mut menu = Vec::new();
    let quit = item("quit", "Quit tray (servers keep running)");
    let login = Node::Check {
        id: "autostart-toggle".into(),
        label: "Launch at login".into(),
        checked: state.autostart_enabled,
    };

    if !state.connected {
        menu.push(disabled(if state.core_starting {
            "Ground Control — starting core…"
        } else {
            "Ground Control — core not running"
        }));
        if let Some(e) = &state.last_error {
            menu.push(disabled(truncate(e, 60)));
        }
        menu.push(Node::Sep);
        menu.push(item_if(
            "core-start",
            "Start Ground Control core",
            !state.core_starting,
        ));
        menu.push(item("retry", "Retry connection"));
        menu.push(Node::Sep);
        menu.push(login);
        menu.push(quit);
        return TrayModel {
            look: Look::Unreachable,
            title: "–".into(),
            menu,
        };
    }

    let listed = sorted_projects(state);
    let running: Vec<&&Project> = listed.iter().filter(|p| p.active()).collect();
    let mem: f64 = running.iter().filter_map(|p| p.mem).sum();
    let header = if running.is_empty() {
        "Ground Control — nothing running".to_string()
    } else {
        format!("Ground Control — {} running · {}", running.len(), fmt_mem(mem))
    };
    menu.push(disabled(header));
    menu.push(Node::Sep);

    if listed.is_empty() {
        menu.push(disabled("No projects yet — Rescan or open the dashboard"));
    }
    for p in listed.iter().take(max_projects) {
        menu.push(project_node(p, now));
    }
    if listed.len() > max_projects {
        menu.push(item(
            "more",
            format!("More… ({} more in dashboard)", listed.len() - max_projects),
        ));
    }
    menu.push(Node::Sep);

    // Profiles
    let profile_label = match &state.active_profile {
        Some(a) => format!("Profile: {a} ✓"),
        None => "Profile: none".to_string(),
    };
    let mut pchildren: Vec<Node> = state
        .profiles
        .iter()
        .map(|name| Node::Check {
            id: format!("profile:{name}"),
            label: name.clone(),
            checked: state.active_profile.as_deref() == Some(name.as_str()),
        })
        .collect();
    if !pchildren.is_empty() {
        pchildren.push(Node::Sep);
    }
    pchildren.push(Node::Check {
        id: "profile-none".into(),
        label: "None".into(),
        checked: state.active_profile.is_none(),
    });
    menu.push(Node::Sub {
        label: profile_label,
        children: pchildren,
    });

    let n_idle = state.idle_running();
    menu.push(item_if("stop-idle", format!("Stop all idle ({n_idle})"), n_idle > 0));
    menu.push(item("start-autostart", "Start all autostart"));
    menu.push(Node::Sep);
    menu.push(Node::Item {
        id: "dashboard".into(),
        label: "Open dashboard".into(),
        enabled: true,
        accel: Some("CmdOrCtrl+D".into()),
    });
    menu.push(item("rescan", "Rescan projects"));
    menu.push(Node::Sep);
    menu.push(login);
    menu.push(quit);

    let crashed = listed.iter().any(|p| p.crashed());
    TrayModel {
        look: if crashed { Look::Crashed } else { Look::Normal },
        title: running.len().to_string(),
        menu,
    }
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n - 1).collect::<String>())
    }
}

/// Plain-text rendering of the menu for debug logs.
pub fn render_text(model: &TrayModel) -> String {
    fn walk(nodes: &[Node], depth: usize, out: &mut String) {
        let pad = "  ".repeat(depth);
        for n in nodes {
            match n {
                Node::Item {
                    label,
                    enabled,
                    accel,
                    ..
                } => {
                    out.push_str(&format!(
                        "{pad}{label}{}{}\n",
                        accel.as_ref().map(|a| format!("   [{a}]")).unwrap_or_default(),
                        if *enabled { "" } else { "   (disabled)" }
                    ));
                }
                Node::Check { label, checked, .. } => {
                    out.push_str(&format!("{pad}[{}] {label}\n", if *checked { "x" } else { " " }))
                }
                Node::Sep => out.push_str(&format!("{pad}────────\n")),
                Node::Sub { label, children } => {
                    out.push_str(&format!("{pad}{label} ▸\n"));
                    walk(children, depth + 1, out);
                }
            }
        }
    }
    let mut out = format!("tray look={:?} title={:?}\n", model.look, model.title);
    walk(&model.menu, 1, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proj(id: &str, status: &str, port: Option<u16>, mem: f64) -> Project {
        Project {
            id: id.into(),
            name: id.into(),
            registry_status: "enabled".into(),
            runnable: true,
            status: status.into(),
            primary_port: port,
            url: Some(format!("https://{id}.localhost")),
            mem: Some(mem),
            ..Default::default()
        }
    }

    fn state() -> State {
        let mut s = State {
            connected: true,
            origin: "http://127.0.0.1:7777".into(),
            profiles: vec!["work".into(), "side".into()],
            active_profile: Some("work".into()),
            ..Default::default()
        };
        let mut idle = proj("dashboard", "stopped", None, 0.0);
        idle.idle = true;
        idle.last_active_at = Some(now_ms() - 3.0 * 86_400_000.0);
        let mut hidden = proj("zzz", "running", Some(1), 0.0);
        hidden.hidden = true;
        let mut discovered = proj("new", "stopped", None, 0.0);
        discovered.registry_status = "discovered".into();
        s.set_projects(vec![
            proj("blog", "running", Some(4101), 1.5 * 1024.0 * 1024.0 * 1024.0),
            proj("api", "running", Some(4102), 1.4 * 1024.0 * 1024.0 * 1024.0),
            proj("crashy", "crashed", None, 0.0),
            idle,
            hidden,
            discovered,
        ]);
        s
    }

    #[test]
    fn header_and_order() {
        let m = build_model(&state(), 25, now_ms());
        let text = render_text(&m);
        assert_eq!(m.title, "2");
        assert_eq!(m.look, Look::Crashed);
        assert!(text.contains("Ground Control — 2 running · 2.9 GB"), "{text}");
        let labels: Vec<&str> = m
            .menu
            .iter()
            .filter_map(|n| match n {
                Node::Sub { label, .. } if !label.starts_with("Profile") => Some(label.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            labels,
            vec!["● api  :4102", "● blog  :4101", "✕ crashy", "○ dashboard  (idle 3d)"]
        );
        assert!(text.contains("Profile: work ✓"));
        assert!(text.contains("Stop all idle (0)"));
    }

    #[test]
    fn caps_list() {
        let mut s = state();
        s.set_projects((0..30).map(|i| proj(&format!("p{i:02}"), "stopped", None, 0.0)).collect());
        let m = build_model(&s, 25, now_ms());
        let subs = m.menu.iter().filter(|n| matches!(n, Node::Sub { .. })).count();
        assert_eq!(subs, 26); // 25 projects + profile submenu
        assert!(render_text(&m).contains("More… (5 more in dashboard)"));
        assert_eq!(m.look, Look::Normal);
        assert_eq!(m.title, "0");
    }

    #[test]
    fn unreachable() {
        let s = State::default();
        let m = build_model(&s, 25, now_ms());
        assert_eq!(m.look, Look::Unreachable);
        assert_eq!(m.title, "–");
        assert!(render_text(&m).contains("Start Ground Control core"));
    }

    #[test]
    fn ws_messages_parse() {
        let m: WsMessage = serde_json::from_str(
            r#"{"type":"event","event":{"id":1,"ts":2,"projectId":"blog","type":"notify:crash","source":"core","payload":{"title":"t","body":"b"}}}"#,
        )
        .unwrap();
        assert!(matches!(m, WsMessage::Event { event } if event.kind == "notify:crash"));
        let m: WsMessage = serde_json::from_str(r#"{"type":"logs","lines":[]}"#).unwrap();
        assert!(matches!(m, WsMessage::Other));
        let m: WsMessage = serde_json::from_str(r#"{"type":"profile","active":null}"#).unwrap();
        assert!(matches!(m, WsMessage::Profile { active: None }));
    }

    #[test]
    fn logs_url() {
        let mut s = state();
        s.dashboard_url = Some("https://groundcontrol.localhost/".into());
        assert_eq!(s.logs_url("blog"), "https://groundcontrol.localhost/#/logs/blog");
    }
}

//! Where to find core and how the tray behaves.
//!
//! Resolution order for each setting: environment variable → ~/.config/groundcontrol/tray.json →
//! core's own config (config.yaml / token file) → built-in default. Re-resolved on every
//! connection attempt, so a token written by a freshly started core is picked up.

use serde::Deserialize;
use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 7777;
pub const DEFAULT_SHORTCUT: &str = "Alt+Super+D";

/// Optional ~/.config/groundcontrol/tray.json. Every field is optional.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrayFile {
    /// Core base URL, e.g. "http://127.0.0.1:7777" (an "/api/v1" suffix is accepted).
    pub api_url: Option<String>,
    /// Path to a token file, instead of <configDir>/token.
    pub token_file: Option<String>,
    /// Global shortcut, e.g. "Alt+Super+D" or "CommandOrControl+Shift+D". "" disables it.
    pub shortcut: Option<String>,
    /// Ground Control repo checkout, used to run packages/cli/dist/index.js for "Start Ground Control core".
    pub repo: Option<String>,
    /// Max projects listed in the menu before "More…".
    pub max_projects: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct CoreTarget {
    /// e.g. http://127.0.0.1:7777 (no trailing slash, no /api/v1)
    pub origin: String,
    pub token: Option<String>,
}

impl CoreTarget {
    pub fn api(&self, path: &str) -> String {
        format!("{}/api/v1{}", self.origin, path)
    }
    pub fn ws_url(&self) -> String {
        let base = self
            .origin
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        format!(
            "{}/api/v1/ws?token={}",
            base,
            self.token.as_deref().unwrap_or("")
        )
    }
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// Same rules as core's resolvePaths(): GROUNDCONTROL_CONFIG_DIR, then $XDG_CONFIG_HOME/groundcontrol.
pub fn config_dir() -> PathBuf {
    if let Some(d) = env_nonempty("GROUNDCONTROL_CONFIG_DIR") {
        return PathBuf::from(d);
    }
    let xdg = env_nonempty("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config"));
    xdg.join("groundcontrol")
}

fn env_nonempty(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

pub fn expand_home(p: &str) -> PathBuf {
    if p == "~" {
        return home();
    }
    match p.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => PathBuf::from(p),
    }
}

pub fn tray_file() -> TrayFile {
    let p = config_dir().join("tray.json");
    match std::fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|e| {
            crate::log!("ignoring {}: {e}", p.display());
            TrayFile::default()
        }),
        Err(_) => TrayFile::default(),
    }
}

/// `settings.apiPort` from config.yaml, found with a tiny line scan (no YAML dependency).
pub fn api_port_from_yaml(yaml: &str) -> Option<u16> {
    let mut in_settings = false;
    for line in yaml.lines() {
        let trimmed = line.trim_end();
        if trimmed.trim_start().starts_with('#') || trimmed.trim().is_empty() {
            continue;
        }
        let indented = line.starts_with(' ') || line.starts_with('\t');
        if !indented {
            in_settings = trimmed.starts_with("settings:");
            continue;
        }
        if in_settings {
            if let Some(v) = trimmed.trim_start().strip_prefix("apiPort:") {
                let v = v.split('#').next().unwrap_or("").trim().trim_matches(['"', '\'']);
                return v.parse().ok();
            }
        }
    }
    None
}

fn normalize_origin(url: &str) -> String {
    let mut u = url.trim().trim_end_matches('/').to_string();
    if let Some(stripped) = u.strip_suffix("/api/v1") {
        u = stripped.to_string();
    }
    if !u.contains("://") {
        u = format!("http://{u}");
    }
    u
}

pub fn resolve_target(tf: &TrayFile) -> CoreTarget {
    let origin = env_nonempty("GROUNDCONTROL_API_URL")
        .or_else(|| tf.api_url.clone())
        .map(|u| normalize_origin(&u))
        .unwrap_or_else(|| {
            let port = std::fs::read_to_string(config_dir().join("config.yaml"))
                .ok()
                .and_then(|y| api_port_from_yaml(&y))
                .unwrap_or(DEFAULT_PORT);
            format!("http://127.0.0.1:{port}")
        });
    let token = env_nonempty("GROUNDCONTROL_TOKEN").or_else(|| {
        let path = tf
            .token_file
            .as_deref()
            .map(expand_home)
            .unwrap_or_else(|| config_dir().join("token"));
        std::fs::read_to_string(path)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    CoreTarget { origin, token }
}

pub fn shortcut(tf: &TrayFile) -> Option<String> {
    let s = std::env::var("GROUNDCONTROL_TRAY_SHORTCUT")
        .ok()
        .or_else(|| tf.shortcut.clone())
        .unwrap_or_else(|| DEFAULT_SHORTCUT.to_string());
    let s = s.trim().to_string();
    (!s.is_empty() && s != "none").then_some(s)
}

pub fn max_projects(tf: &TrayFile) -> usize {
    tf.max_projects.unwrap_or(25).clamp(1, 200)
}

const CLI_REL: &str = "packages/cli/dist/index.js";

fn is_repo(dir: &Path) -> bool {
    dir.join(CLI_REL).is_file()
}

/// The Ground Control checkout whose CLI starts core: GROUNDCONTROL_REPO → tray.json "repo" → walk up from
/// the executable (works for target/release/… and the bundled .app inside the repo).
pub fn find_repo(tf: &TrayFile) -> Option<PathBuf> {
    let explicit = env_nonempty("GROUNDCONTROL_REPO")
        .or_else(|| tf.repo.clone())
        .map(|p| expand_home(&p));
    if let Some(p) = explicit {
        if is_repo(&p) {
            return Some(p);
        }
        crate::log!("GROUNDCONTROL_REPO/tray.json repo {} has no {CLI_REL}", p.display());
    }
    let exe = std::env::current_exe().ok()?;
    let exe = exe.canonicalize().unwrap_or(exe);
    exe.ancestors().find(|d| is_repo(d)).map(Path::to_path_buf)
}

pub fn cli_entry(repo: &Path) -> PathBuf {
    repo.join(CLI_REL)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_api_port() {
        let y = "scanRoots:\n  - ~/code\nsettings:\n  tld: localhost\n  apiPort: 7788 # custom\nprojects: {}\n";
        assert_eq!(api_port_from_yaml(y), Some(7788));
        assert_eq!(api_port_from_yaml("settings:\n  tld: x\n"), None);
        assert_eq!(
            api_port_from_yaml("other:\n  apiPort: 1\nsettings:\n  apiPort: \"9000\"\n"),
            Some(9000)
        );
    }

    #[test]
    fn normalizes_origin() {
        assert_eq!(normalize_origin("http://127.0.0.1:7777/api/v1/"), "http://127.0.0.1:7777");
        assert_eq!(normalize_origin("127.0.0.1:9"), "http://127.0.0.1:9");
        let t = CoreTarget { origin: "http://127.0.0.1:9".into(), token: Some("abc".into()) };
        assert_eq!(t.ws_url(), "ws://127.0.0.1:9/api/v1/ws?token=abc");
        assert_eq!(t.api("/projects"), "http://127.0.0.1:9/api/v1/projects");
    }
}

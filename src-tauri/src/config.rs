//! Window placement persistence: ~/.aether-presence/config.json

use serde::{Deserialize, Serialize};
use std::{fs, io, path::PathBuf};

pub const MIN_SIZE: f64 = 160.0;
pub const MAX_SIZE: f64 = 800.0;
pub const DEFAULT_SIZE: f64 = 280.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// Outer window position in physical pixels. `None` = center on primary monitor.
    pub x: Option<i32>,
    pub y: Option<i32>,
    /// Edge length in logical pixels (window is always square).
    pub size: f64,
    pub always_on_top: bool,
    /// Control server port (HTTP + WS share it).
    pub port: u16,
    /// Seconds without an update before a non-idle state reverts to idle.
    pub idle_timeout_secs: f64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            size: DEFAULT_SIZE,
            always_on_top: true,
            port: 9420,
            idle_timeout_secs: 15.0,
        }
    }
}

pub fn path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".aether-presence").join("config.json"))
}

impl Config {
    pub fn load() -> Self {
        let Some(p) = path() else { return Self::default() };
        match fs::read_to_string(&p) {
            Ok(s) => match serde_json::from_str::<Config>(&s) {
                Ok(mut c) => {
                    c.size = c.size.clamp(MIN_SIZE, MAX_SIZE);
                    if !(c.idle_timeout_secs > 0.0) {
                        c.idle_timeout_secs = 15.0;
                    }
                    c
                }
                Err(e) => {
                    eprintln!("[aether] ignoring malformed {}: {e}", p.display());
                    Self::default()
                }
            },
            Err(_) => Self::default(),
        }
    }

    /// Atomic write (tmp + rename) so a crash mid-write never corrupts the file.
    pub fn save(&self) -> io::Result<()> {
        let Some(p) = path() else { return Ok(()) };
        if let Some(dir) = p.parent() {
            fs::create_dir_all(dir)?;
        }
        let tmp = p.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        fs::rename(tmp, p)
    }
}

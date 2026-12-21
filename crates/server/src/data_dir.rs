//! Where the server keeps per-device data (settings, highscores, the queue,
//! library indexes, the phone certificate).
//!
//! Default: the platform's per-user data directory, without a dependency:
//! - Linux and other Unix: `$XDG_DATA_HOME/ultragecko`, else
//!   `~/.local/share/ultragecko`;
//! - Windows: `%APPDATA%\ultragecko`;
//! - macOS: `~/Library/Application Support/ultragecko`.
//!
//! Library indexes and the thumbnail cache go to the same directory, except
//! on Windows: `%LOCALAPPDATA%\ultragecko` ([`default_local_dir`]).
//!
//! `--data-dir` overrides both (tests use throwaway directories).

use std::{ffi::OsString, path::PathBuf};

/// Folder name below the platform data directory.
pub const APP_DIR: &str = "ultragecko";

/// The per-user data directory, or `None` if the environment names no home.
pub fn default_data_dir() -> Option<PathBuf> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
    resolve(std::env::consts::OS, var)
}

/// [`default_data_dir`] for a given OS and environment (testable).
pub fn resolve(os: &str, var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let base = match os {
        "windows" => var("APPDATA").map(PathBuf::from),
        "macos" => var("HOME").map(|h| PathBuf::from(h).join("Library/Application Support")),
        _ => var("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| var("HOME").map(|h| PathBuf::from(h).join(".local/share"))),
    }?;
    Some(base.join(APP_DIR))
}

/// Where library indexes and caches go when no `--data-dir` is given: on
/// Windows `%LOCALAPPDATA%\ultragecko`, so large, rebuildable files stay out
/// of the roaming profile; elsewhere `None` (the data directory).
pub fn default_local_dir() -> Option<PathBuf> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
    resolve_local(std::env::consts::OS, var)
}

/// [`default_local_dir`] for a given OS and environment (testable).
pub fn resolve_local(os: &str, var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    match os {
        "windows" => var("LOCALAPPDATA").map(|d| PathBuf::from(d).join(APP_DIR)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_dirs() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |k: &str| {
                pairs
                    .iter()
                    .find(|(n, _)| *n == k)
                    .map(|(_, v)| OsString::from(v))
            }
        };
        assert_eq!(
            resolve("linux", env(&[("HOME", "/home/a")])),
            Some(PathBuf::from("/home/a/.local/share/ultragecko"))
        );
        // XDG_DATA_HOME must be absolute, and "/x/data" is absolute only on
        // Unix hosts (Windows wants a drive), where that branch runs anyway.
        if cfg!(unix) {
            assert_eq!(
                resolve(
                    "linux",
                    env(&[("HOME", "/home/a"), ("XDG_DATA_HOME", "/x/data")])
                ),
                Some(PathBuf::from("/x/data/ultragecko"))
            );
        }
        // A relative XDG_DATA_HOME is invalid by the spec and ignored.
        assert_eq!(
            resolve("linux", env(&[("HOME", "/h"), ("XDG_DATA_HOME", "rel")])),
            Some(PathBuf::from("/h/.local/share/ultragecko"))
        );
        assert_eq!(
            resolve("macos", env(&[("HOME", "/Users/a")])),
            Some(PathBuf::from(
                "/Users/a/Library/Application Support/ultragecko"
            ))
        );
        assert_eq!(
            resolve(
                "windows",
                env(&[("APPDATA", r"C:\Users\a\AppData\Roaming")])
            ),
            Some(PathBuf::from(r"C:\Users\a\AppData\Roaming").join("ultragecko"))
        );
        assert_eq!(resolve("linux", env(&[])), None);
    }

    #[test]
    fn local_dirs() {
        let env =
            |k: &str| (k == "LOCALAPPDATA").then(|| OsString::from(r"C:\Users\a\AppData\Local"));
        assert_eq!(
            resolve_local("windows", env),
            Some(PathBuf::from(r"C:\Users\a\AppData\Local").join("ultragecko"))
        );
        assert_eq!(resolve_local("linux", env), None);
    }
}

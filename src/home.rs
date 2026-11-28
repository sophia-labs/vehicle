//! Finding the engine the way every Sophia tool does.
//!
//! The Sophia home is chosen by one ordered rule (the `sophia-home` crate: a flag, `SOPHIA_HOME`, the older
//! profile variables, then the directories that already exist, then `~/sophia`). An engine serving a home writes
//! its discovery record `<home>/loopback.json`; its owner key is `<home>/selfhost-key.json`.
//!
//! A ride's address, in order: `--gardend`, `VEHICLE_GARDEND`, `SOPHIA_DOOR`, the live record of the resolved
//! home, and only then the fixed [`DEFAULT_GARDEND_URL`]. A ride's token variable: `--token-env` when given, else
//! `VEHICLE_TOKEN`, then `SOPHIA_TOKEN`. Its key file: `--key-file` / `VEHICLE_KEY_FILE`, else the resolved home's
//! owner key. The `VEHICLE_*` names win over the `SOPHIA_*` ones: they are more specific.
//!
//! Everything here takes the environment as a parameter, so the order can be tested without touching the real one.

use crate::ride::DEFAULT_GARDEND_URL;
use anyhow::{Result, bail};
use serde_json::{Value, json};
use sophia_home::{Env, Record, ResolveError, Resolved};
use std::path::{Path, PathBuf};

pub use sophia_home::{ENV_SOPHIA_HOME, KEY_FILE, RECORD_FILE, process_env};

/// Vehicle's own address variable.
pub const ENV_VEHICLE_GARDEND: &str = "VEHICLE_GARDEND";
/// The address variable every Sophia tool reads (an engine URL, or `local` for "the engine of my home").
pub const ENV_SOPHIA_DOOR: &str = "SOPHIA_DOOR";
/// Vehicle's own token variable.
pub const ENV_VEHICLE_TOKEN: &str = "VEHICLE_TOKEN";
/// The token variable every Sophia tool reads.
pub const ENV_SOPHIA_TOKEN: &str = "SOPHIA_TOKEN";

/// What the home's discovery record says, as far as a ride cares.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecordState {
    /// No home could be resolved, so no record was looked for.
    NoHome,
    /// `<home>/loopback.json` does not exist.
    Missing,
    /// It exists but does not parse (or cannot be read).
    Unreadable(String),
    /// It names an engine that is not serving (its pid is gone or its port does not accept).
    Stale { port: u16, pid: Option<u32> },
    /// An engine is serving the home right now.
    Live {
        port: u16,
        pid: Option<u32>,
        api_url: Option<String>,
    },
}

impl RecordState {
    /// Read `<home>/loopback.json` and test whether its engine is live (pid alive and port accepting).
    pub fn probe(home: &Path) -> Self {
        match sophia_home::read_record(home) {
            Ok(None) => RecordState::Missing,
            Err(error) => RecordState::Unreadable(error.to_string()),
            Ok(Some(record)) => Self::of(&record, record.is_live()),
        }
    }

    fn of(record: &Record, live: bool) -> Self {
        if live {
            RecordState::Live {
                port: record.port,
                pid: record.pid,
                api_url: record.api_url.clone(),
            }
        } else {
            RecordState::Stale {
                port: record.port,
                pid: record.pid,
            }
        }
    }

    /// A stable id for `vehicle home --json`.
    pub fn id(&self) -> &'static str {
        match self {
            RecordState::NoHome => "no-home",
            RecordState::Missing => "missing",
            RecordState::Unreadable(_) => "unreadable",
            RecordState::Stale { .. } => "stale",
            RecordState::Live { .. } => "live",
        }
    }
}

/// Which rule chose the ride's address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressSource {
    /// `--gardend`.
    Flag,
    /// `VEHICLE_GARDEND`.
    VehicleGardendEnv,
    /// `SOPHIA_DOOR`.
    SophiaDoorEnv,
    /// The live discovery record of the resolved home.
    Record,
    /// Nothing else applied: the fixed [`DEFAULT_GARDEND_URL`].
    Fallback,
}

impl AddressSource {
    /// A stable machine-readable id.
    pub fn id(self) -> &'static str {
        match self {
            AddressSource::Flag => "flag",
            AddressSource::VehicleGardendEnv => "env:VEHICLE_GARDEND",
            AddressSource::SophiaDoorEnv => "env:SOPHIA_DOOR",
            AddressSource::Record => "record",
            AddressSource::Fallback => "default",
        }
    }
}

/// The address a ride uses, why, and what the home looked like.
#[derive(Debug, Clone)]
pub struct EngineLookup {
    pub url: String,
    pub source: AddressSource,
    pub home: std::result::Result<Resolved, ResolveError>,
    pub record: RecordState,
}

/// The home for `flag` (`--home`) against `env` and the user's home directory.
pub fn resolve_home(
    flag: Option<&Path>,
    env: Env,
    user_home: Option<&Path>,
    os: &str,
) -> std::result::Result<Resolved, ResolveError> {
    sophia_home::resolve(flag, env, user_home, os)
}

/// [`resolve_home`] against the real process environment.
pub fn resolve_home_from_process(
    flag: Option<&Path>,
) -> std::result::Result<Resolved, ResolveError> {
    sophia_home::resolve_from_process(flag)
}

/// The address named outright: `--gardend`, `VEHICLE_GARDEND`, `SOPHIA_DOOR` (in that order). `SOPHIA_DOOR=local`
/// names no address (it means "the engine of my home"); a door that ends in `/mcp` (the MCP endpoint other tools
/// take) is read as the engine it belongs to.
pub fn named_address(flag: Option<&str>, env: Env) -> Result<Option<(String, AddressSource)>> {
    let blank = |value: &str| value.trim().is_empty();
    if let Some(url) = flag.filter(|value| !blank(value)) {
        return Ok(Some((url.trim().to_string(), AddressSource::Flag)));
    }
    if let Some(url) = env(ENV_VEHICLE_GARDEND).filter(|value| !blank(value)) {
        return Ok(Some((
            url.trim().to_string(),
            AddressSource::VehicleGardendEnv,
        )));
    }
    if let Some(door) = env(ENV_SOPHIA_DOOR).filter(|value| !blank(value)) {
        let door = door.trim();
        if door.eq_ignore_ascii_case("local") {
            return Ok(None);
        }
        if !(door.starts_with("http://") || door.starts_with("https://")) {
            bail!(
                "${ENV_SOPHIA_DOOR} must be `local` or an http(s) address of an engine, not {door:?}"
            );
        }
        let base = door.trim_end_matches('/');
        let base = base.strip_suffix("/mcp").unwrap_or(base);
        return Ok(Some((base.to_string(), AddressSource::SophiaDoorEnv)));
    }
    Ok(None)
}

/// The address of a live record: its `apiUrl` when that is a loopback http address, else `127.0.0.1:<port>`.
fn record_address(port: u16, api_url: Option<&str>) -> String {
    match api_url.map(|url| url.trim().trim_end_matches('/')) {
        Some(url) if url.starts_with("http://127.") || url.starts_with("http://localhost") => {
            url.to_string()
        }
        _ => format!("http://127.0.0.1:{port}"),
    }
}

/// Choose the ride's address: a named one, else the live record of the home, else the fixed default.
/// `probe` reads a home's record (it is [`RecordState::probe`] outside tests); it is called only when no address
/// is named.
pub fn lookup(
    flag: Option<&str>,
    env: Env,
    home: std::result::Result<Resolved, ResolveError>,
    probe: &dyn Fn(&Path) -> RecordState,
) -> Result<EngineLookup> {
    if let Some((url, source)) = named_address(flag, env)? {
        return Ok(EngineLookup {
            url,
            source,
            home,
            record: RecordState::NoHome,
        });
    }
    let record = match &home {
        Ok(resolved) => probe(&resolved.dir),
        Err(_) => RecordState::NoHome,
    };
    let (url, source) = match &record {
        RecordState::Live { port, api_url, .. } => (
            record_address(*port, api_url.as_deref()),
            AddressSource::Record,
        ),
        _ => (DEFAULT_GARDEND_URL.to_string(), AddressSource::Fallback),
    };
    Ok(EngineLookup {
        url,
        source,
        home,
        record,
    })
}

impl EngineLookup {
    /// What to say when this address does not answer: which home was resolved and why, what its record says,
    /// and what to run.
    pub fn unreachable_hint(&self) -> String {
        let home = match &self.home {
            Ok(resolved) => format!(
                "the Sophia home is {} ({}; rule {})",
                resolved.dir.display(),
                resolved.rule.describe(),
                resolved.rule.id()
            ),
            Err(error) => error.to_string(),
        };
        match self.source {
            AddressSource::Flag => format!("the address was given by --gardend; {home}"),
            AddressSource::VehicleGardendEnv => {
                format!("the address was set by ${ENV_VEHICLE_GARDEND}; {home}")
            }
            AddressSource::SophiaDoorEnv => {
                format!("the address was set by ${ENV_SOPHIA_DOOR}; {home}")
            }
            AddressSource::Record => format!(
                "{home}, and its {RECORD_FILE} named this engine, which has stopped answering; run `sophia up` to start it again"
            ),
            AddressSource::Fallback => {
                let record = match &self.record {
                    RecordState::NoHome => String::from("no record could be looked for"),
                    RecordState::Missing => format!("no engine has written {RECORD_FILE} there"),
                    RecordState::Unreadable(why) => {
                        format!("its {RECORD_FILE} cannot be read ({why})")
                    }
                    RecordState::Stale { port, pid } => format!(
                        "its {RECORD_FILE} names an engine that is not running (port {port}, pid {})",
                        pid.map_or_else(|| "none".to_string(), |pid| pid.to_string())
                    ),
                    RecordState::Live { .. } => String::from("its record is live"),
                };
                format!(
                    "{home}, and {record}, so this is the fixed fallback address; run `sophia up` to start the engine for that home (or set SOPHIA_HOME to the home you meant, or pass --gardend)"
                )
            }
        }
    }

    /// The owner key of the resolved home, when there is a home.
    pub fn home_key_file(&self) -> Option<PathBuf> {
        self.home
            .as_ref()
            .ok()
            .map(|resolved| resolved.dir.join(KEY_FILE))
    }

    /// `vehicle home --json`: the home fields as `sophia home --json` prints them, plus the address.
    pub fn to_json(&self) -> Value {
        let mut out = match &self.home {
            Ok(resolved) => json!({
                "home": resolved.dir.display().to_string(),
                "rule": resolved.rule.id(),
                "reason": resolved.rule.describe(),
            }),
            Err(error) => json!({ "home": null, "rule": null, "reason": error.to_string() }),
        };
        let record = match &self.record {
            RecordState::Live { port, pid, .. } | RecordState::Stale { port, pid } => {
                json!({ "state": self.record.id(), "port": port, "pid": pid })
            }
            RecordState::Unreadable(why) => json!({ "state": self.record.id(), "error": why }),
            _ => json!({ "state": self.record.id() }),
        };
        out["address"] = json!(self.url);
        out["addressSource"] = json!(self.source.id());
        out["record"] = record;
        out["keyFile"] = json!(self.home_key_file().map(|path| path.display().to_string()));
        out
    }
}

/// The token variable to read: `--token-env` when given, else `VEHICLE_TOKEN`, then `SOPHIA_TOKEN`. Returns the
/// name and value of the first one set (blank counts as unset).
pub fn token_from_env(explicit: Option<&str>, env: Env) -> Option<(String, String)> {
    let names: Vec<&str> = match explicit {
        Some(name) => vec![name],
        None => vec![ENV_VEHICLE_TOKEN, ENV_SOPHIA_TOKEN],
    };
    names.into_iter().find_map(|name| {
        env(name)
            .filter(|value| !value.trim().is_empty())
            .map(|value| (name.to_string(), value))
    })
}

/// The token variable names a ride reads, for messages.
pub fn token_names(explicit: Option<&str>) -> String {
    match explicit {
        Some(name) => format!("${name}"),
        None => format!("${ENV_VEHICLE_TOKEN} or ${ENV_SOPHIA_TOKEN}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sophia_home::Rule;
    use std::collections::HashMap;

    fn env_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn lookup_in(
        map: &HashMap<String, String>,
        flag: Option<&str>,
        user_home: &Path,
        probe: &dyn Fn(&Path) -> RecordState,
    ) -> Result<EngineLookup> {
        let env = |key: &str| map.get(key).cloned().filter(|v| !v.trim().is_empty());
        let home = resolve_home(None, &env, Some(user_home), "linux");
        lookup(flag, &env, home, probe)
    }

    fn live(port: u16) -> impl Fn(&Path) -> RecordState {
        move |_| RecordState::Live {
            port,
            pid: Some(42),
            api_url: Some(format!("http://127.0.0.1:{port}")),
        }
    }

    #[test]
    fn named_addresses_win_in_order_flag_vehicle_sophia() {
        let user = tempfile::tempdir().unwrap();
        let all = env_of(&[
            (ENV_VEHICLE_GARDEND, "http://127.0.0.1:2"),
            (ENV_SOPHIA_DOOR, "http://127.0.0.1:3"),
        ]);
        let probe_never = |_: &Path| -> RecordState { panic!("a named address reads no record") };
        let got = lookup_in(&all, Some("http://127.0.0.1:1"), user.path(), &probe_never).unwrap();
        assert_eq!(
            (got.url.as_str(), got.source),
            ("http://127.0.0.1:1", AddressSource::Flag)
        );
        let got = lookup_in(&all, None, user.path(), &probe_never).unwrap();
        assert_eq!(
            (got.url.as_str(), got.source),
            ("http://127.0.0.1:2", AddressSource::VehicleGardendEnv)
        );
        let door = env_of(&[(ENV_SOPHIA_DOOR, "http://127.0.0.1:3/mcp/")]);
        let got = lookup_in(&door, None, user.path(), &probe_never).unwrap();
        assert_eq!(
            (got.url.as_str(), got.source),
            ("http://127.0.0.1:3", AddressSource::SophiaDoorEnv)
        );
        // A blank value counts as unset; SOPHIA_DOOR=local means the engine of the home.
        let blank = env_of(&[(ENV_VEHICLE_GARDEND, "  "), (ENV_SOPHIA_DOOR, "local")]);
        let got = lookup_in(&blank, Some(""), user.path(), &live(9)).unwrap();
        assert_eq!(
            (got.url.as_str(), got.source),
            ("http://127.0.0.1:9", AddressSource::Record)
        );
        let bad = env_of(&[(ENV_SOPHIA_DOOR, "127.0.0.1:3")]);
        assert!(lookup_in(&bad, None, user.path(), &probe_never).is_err());
    }

    #[test]
    fn a_live_record_in_the_resolved_home_beats_the_fixed_default() {
        let user = tempfile::tempdir().unwrap();
        let chosen = tempfile::tempdir().unwrap();
        let map = env_of(&[(ENV_SOPHIA_HOME, chosen.path().to_str().unwrap())]);
        let want = chosen.path().to_path_buf();
        let probe = move |dir: &Path| {
            assert_eq!(dir, want, "the record is read from the resolved home");
            RecordState::Live {
                port: 41234,
                pid: Some(7),
                api_url: None,
            }
        };
        let got = lookup_in(&map, None, user.path(), &probe).unwrap();
        assert_eq!(got.url, "http://127.0.0.1:41234");
        assert_eq!(got.source, AddressSource::Record);
        assert_eq!(got.home.as_ref().unwrap().rule, Rule::SophiaHomeEnv);
        assert_eq!(got.home_key_file().unwrap(), chosen.path().join(KEY_FILE));
    }

    #[test]
    fn no_live_record_falls_back_to_the_fixed_address_and_says_why() {
        let user = tempfile::tempdir().unwrap();
        let empty = env_of(&[]);
        for state in [
            RecordState::Missing,
            RecordState::Stale {
                port: 5,
                pid: Some(6),
            },
            RecordState::Unreadable("bad json".into()),
        ] {
            let s = state.clone();
            let got = lookup_in(&empty, None, user.path(), &move |_| s.clone()).unwrap();
            assert_eq!(got.url, DEFAULT_GARDEND_URL);
            assert_eq!(got.source, AddressSource::Fallback);
            assert_eq!(got.home.as_ref().unwrap().rule, Rule::Default);
            let hint = got.unreachable_hint();
            assert!(
                hint.contains(&user.path().join("sophia").display().to_string()),
                "{hint}"
            );
            assert!(hint.contains("default:~/sophia"), "{hint}");
            assert!(hint.contains("sophia up"), "{hint}");
        }
    }

    #[test]
    fn the_home_follows_the_shared_rule() {
        let user = tempfile::tempdir().unwrap();
        let none = env_of(&[]);
        let env = |key: &str| none.get(key).cloned();
        // Nothing on disk: ~/sophia by default.
        let got = resolve_home(None, &env, Some(user.path()), "linux").unwrap();
        assert_eq!(
            (got.dir, got.rule),
            (user.path().join("sophia"), Rule::Default)
        );
        // The application-data home, once it exists.
        let app = user.path().join(".local/share/sophia");
        std::fs::create_dir_all(&app).unwrap();
        let got = resolve_home(None, &env, Some(user.path()), "linux").unwrap();
        assert_eq!((got.dir, got.rule), (app, Rule::ExistingAppData));
        // ~/sophia, once it exists, beats it.
        std::fs::create_dir_all(user.path().join("sophia")).unwrap();
        let got = resolve_home(None, &env, Some(user.path()), "linux").unwrap();
        assert_eq!(got.rule, Rule::ExistingHomeSophia);
        // SOPHIA_HOME beats what exists; the flag beats SOPHIA_HOME.
        let set = env_of(&[(ENV_SOPHIA_HOME, "/elsewhere")]);
        let env = |key: &str| set.get(key).cloned();
        let got = resolve_home(None, &env, Some(user.path()), "linux").unwrap();
        assert_eq!(
            (got.dir, got.rule),
            (PathBuf::from("/elsewhere"), Rule::SophiaHomeEnv)
        );
        let got = resolve_home(
            Some(Path::new("/flagged")),
            &env,
            Some(user.path()),
            "linux",
        )
        .unwrap();
        assert_eq!((got.dir, got.rule), (PathBuf::from("/flagged"), Rule::Flag));
    }

    #[test]
    fn a_real_record_is_read_and_tested_for_life() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(RecordState::probe(home.path()), RecordState::Missing);
        std::fs::write(home.path().join(RECORD_FILE), b"{not json").unwrap();
        assert!(matches!(
            RecordState::probe(home.path()),
            RecordState::Unreadable(_)
        ));
        // A record whose pid is this process is never live (the engine's own rule).
        std::fs::write(
            home.path().join(RECORD_FILE),
            format!(r#"{{"port": 1, "pid": {}}}"#, std::process::id()),
        )
        .unwrap();
        assert_eq!(
            RecordState::probe(home.path()),
            RecordState::Stale {
                port: 1,
                pid: Some(std::process::id())
            }
        );
    }

    #[test]
    fn token_variables_vehicle_first_then_sophia_and_an_explicit_name_alone() {
        let both = env_of(&[
            (ENV_VEHICLE_TOKEN, "v"),
            (ENV_SOPHIA_TOKEN, "s"),
            ("MINE", "m"),
        ]);
        let env = |key: &str| both.get(key).cloned();
        assert_eq!(
            token_from_env(None, &env),
            Some(("VEHICLE_TOKEN".into(), "v".into()))
        );
        assert_eq!(
            token_from_env(Some("MINE"), &env),
            Some(("MINE".into(), "m".into()))
        );
        let sophia = env_of(&[(ENV_VEHICLE_TOKEN, " "), (ENV_SOPHIA_TOKEN, "s")]);
        let env = |key: &str| sophia.get(key).cloned();
        assert_eq!(
            token_from_env(None, &env),
            Some(("SOPHIA_TOKEN".into(), "s".into()))
        );
        // An explicit name is the only one read.
        assert_eq!(token_from_env(Some("VEHICLE_TOKEN"), &env), None);
    }

    #[test]
    fn home_json_carries_the_rule_ids_sophia_prints() {
        let user = tempfile::tempdir().unwrap();
        let got = lookup_in(&env_of(&[]), None, user.path(), &|_| RecordState::Missing).unwrap();
        let out = got.to_json();
        assert_eq!(out["rule"], "default:~/sophia");
        assert_eq!(out["reason"], "default; nothing else was set or found");
        assert_eq!(out["address"], DEFAULT_GARDEND_URL);
        assert_eq!(out["addressSource"], "default");
        assert_eq!(out["record"]["state"], "missing");
    }
}

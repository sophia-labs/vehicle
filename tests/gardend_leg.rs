//! The ride through a real gardend: `VEHICLE_TEST_GARDEND=<path to a gardend binary>` starts it on a
//! throwaway profile and a free port, with the faux `vehicle-host` as its service `vehicle`
//! (`GARDEN_VEHICLE_MANIFEST`). gardend authenticates the key and a member token, mints identity, binds the
//! graph and streams; the room, the chimes and the JSONL ride go through it as they would on a laptop.
//! The second test goes through gardend's door (`/o/<owner>/g/<graph>`, the hosted address shape), which lets
//! service routes through from gardend's round-4 door on (commit fcfe1ea); an older gardend fails it with a
//! message saying so. Without the variable both tests say SKIPPED.

mod support;

use serde_json::{Value, json};
use std::{
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use support::{Tty, faux_service_script, host_available, repo_root, wait_for};
use vehicle::ride::{
    ChimeRequest, CreateSession, Credential, Delivery, RideClient, RideEndpoint, StreamItem,
    is_ride_error, mint_id,
};

const GRAPH: &str = "gardend-leg";

struct Gardend {
    child: Child,
    binary: PathBuf,
    url: String,
    dir: tempfile::TempDir,
}

impl Gardend {
    fn start(binary: PathBuf) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let host_dir = repo_root().join("ts/packages/vehicle-host");
        let manifest = dir.path().join("vehicle-service.json");
        std::fs::write(
            &manifest,
            json!({
                "serviceId": "vehicle",
                "command": "node",
                "args": ["--conditions=sophia-source", faux_service_script()],
                "workingDir": host_dir,
                "healthPath": "/health",
                "proxyMount": "/services/vehicle",
                "memberAccess": "all",
            })
            .to_string(),
        )
        .unwrap();
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut command = Command::new(&binary);
        command
            .args(["serve", "--profile"])
            .arg(dir.path().join("profile"))
            .args(["--port", &port.to_string()])
            .env("GARDEN_VEHICLE_MANIFEST", &manifest)
            .env("GARDEN_CHOREOGRAPH_AUTOSTART", "0")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (name, _) in std::env::vars() {
            if name.starts_with("GARDEN_") && name != "GARDEN_VEHICLE_MANIFEST" {
                command.env_remove(name);
            }
        }
        let child = command.spawn().expect("start gardend");
        let gardend = Self {
            child,
            binary,
            url: format!("http://127.0.0.1:{port}"),
            dir,
        };
        // gardend says "running" once the process starts; the host answers its health a moment later. Its health
        // through gardend's proxy is the readiness (`/self-host.json` is served only with a UI in newer gardends).
        let deadline = Instant::now() + Duration::from_secs(60);
        let http = reqwest::blocking::Client::new();
        loop {
            let healthy = Credential::from_key_file(&gardend.key_file()).is_ok_and(|key| {
                http.get(format!("{}/services/vehicle/health", gardend.url))
                    .header("authorization", key.bearer_header())
                    .send()
                    .is_ok_and(|response| response.status().is_success())
            });
            if healthy {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "gardend did not serve vehicle in time"
            );
            thread::sleep(Duration::from_millis(250));
        }
        gardend
    }

    fn profile(&self) -> PathBuf {
        self.dir.path().join("profile")
    }

    fn key_file(&self) -> PathBuf {
        self.profile().join("selfhost-key.json")
    }

    fn client(&self, credential: Credential, graph: Option<&str>, client_id: &str) -> RideClient {
        RideClient::new(RideEndpoint::new(&self.url, graph, credential, client_id).unwrap())
            .unwrap()
    }

    /// A `--grant member` token: another person (or agent) on this gardend.
    fn member_token(&self) -> Credential {
        let output = Command::new(&self.binary)
            .args([
                "token", "create", "--label", "leg", "--grant", "member", "--json",
            ])
            .arg("--profile-dir")
            .arg(self.profile())
            .output()
            .unwrap();
        assert!(output.status.success(), "token create failed");
        let created: Value = serde_json::from_slice(&output.stdout).unwrap();
        Credential::new(created["token"].as_str().unwrap()).unwrap()
    }
}

impl Drop for Gardend {
    fn drop(&mut self) {
        // SIGTERM: gardend stops its services (the faux host) before it exits.
        let _ = Command::new("kill")
            .args(["-TERM", &self.child.id().to_string()])
            .status();
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn gardend_binary(test: &str) -> Option<PathBuf> {
    if !host_available(test) {
        return None;
    }
    match std::env::var_os("VEHICLE_TEST_GARDEND") {
        Some(path) if Path::new(&path).is_file() => Some(PathBuf::from(path)),
        _ => {
            eprintln!("SKIPPED {test}: set VEHICLE_TEST_GARDEND to a gardend binary");
            None
        }
    }
}

#[test]
fn rooms_chimes_and_rides_go_through_gardend() {
    let Some(binary) = gardend_binary("rooms_chimes_and_rides_go_through_gardend") else {
        return;
    };
    let gardend = Gardend::start(binary);
    let owner_key = Credential::from_key_file(&gardend.key_file()).unwrap();
    let driver = gardend.client(owner_key.clone(), Some(GRAPH), "leg-room");

    // A session on the graph gardend binds from the path; the principal is gardend's ("owner").
    let session = driver
        .create_session(&CreateSession {
            request_id: mint_id("leg"),
            title: Some("gardend leg".to_string()),
            model: None,
            profile: None,
            claim: true,
        })
        .unwrap();
    assert_eq!(session.graph_id, GRAPH);
    let session_id = session.session_id;

    // SSE through gardend's proxy, with the live text.
    let stream = driver
        .open_stream(&session_id, 0)
        .unwrap()
        .expect("gardend streams");
    driver
        .say(&session_id, Delivery::Prompt, "through gardend")
        .unwrap();
    let mut deltas = String::new();
    for item in stream {
        match item.unwrap() {
            StreamItem::Delta(delta) => deltas.push_str(&delta),
            StreamItem::Event(event) if event.kind == "run.settled" => break,
            StreamItem::Event(_) => {}
        }
    }
    assert_eq!(deltas, "faux heard: through gardend");

    // A member chimes; gardend minted its principal, and it cannot read the owner's session.
    let member = gardend.client(gardend.member_token(), None, "codex");
    assert!(is_ride_error(
        &member.inspect(&session_id).unwrap_err(),
        "not_found"
    ));
    let pending = member
        .chime(
            &session_id,
            &ChimeRequest {
                request_id: mint_id("leg-chime"),
                author: "Codex".to_string(),
                delivery: Delivery::FollowUp,
                text: "from a member".to_string(),
            },
        )
        .unwrap();
    assert_eq!(pending.disposition, "pending");
    let waiting = driver.inspect(&session_id).unwrap().chimes;
    assert!(waiting[0].principal.starts_with("token:"), "{waiting:?}");
    let cursor = driver.inspect(&session_id).unwrap().cursor;
    driver
        .resolve_chime(&session_id, pending.chime_id.as_deref().unwrap(), true)
        .unwrap();
    wait_for(
        &driver,
        &session_id,
        cursor,
        Duration::from_secs(20),
        |event| event.kind == "run.settled",
    );
    let transcript = driver.inspect(&session_id).unwrap().transcript;
    assert_eq!(
        transcript.last().unwrap().text,
        "faux heard: [Codex collaborator]\nfrom a member"
    );
    driver
        .release(&session_id, &mint_id("leg-release"))
        .unwrap();

    // The room, in a terminal, through gardend: it claims, drives a turn, and leaves the wheel free.
    let mut room = Tty::spawn(
        &gardend.url,
        &gardend.key_file(),
        &["room", &session_id, "--client-id", "leg-tty"],
    );
    room.wait_text("driver=you");
    room.wait_text("from a member");
    room.type_keys("the room through gardend\r");
    room.wait_text("faux heard: the room through gardend");
    room.frame("08-gardend-room");
    room.type_keys("\x03");
    let deadline = Instant::now() + Duration::from_secs(10);
    while room.child.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "the room did not leave");
        thread::sleep(Duration::from_millis(50));
    }
    assert!(driver.inspect(&session_id).unwrap().session.lease.is_none());
}

const DOOR_GRAPH: &str = "door-leg";

/// What `vehicle` prints or answers, with only `SOPHIA_DOOR` and `SOPHIA_TOKEN` naming where and who.
fn vehicle_at_door(door: &str, token: &str, home: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_vehicle"));
    command.args(args).env_clear();
    for name in ["PATH", "TERM"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command
        .env("HOME", home)
        .env("SOPHIA_DOOR", door)
        .env("SOPHIA_TOKEN", token);
    command
}

#[test]
fn one_vehicle_rides_through_gardends_door() {
    let Some(binary) = gardend_binary("one_vehicle_rides_through_gardends_door") else {
        return;
    };
    let gardend = Gardend::start(binary);
    let owner_key = Credential::from_key_file(&gardend.key_file()).unwrap();
    let http = reqwest::blocking::Client::new();
    let bearer = owner_key.bearer_header();

    // A graph to ride on (the door answers only for a graph that exists), and the owner the door names.
    let made = http
        .post(format!("{}/graphs", gardend.url))
        .header("authorization", &bearer)
        .json(&json!({"graph_id": DOOR_GRAPH, "title": "Door leg"}))
        .send()
        .unwrap();
    assert!(
        made.status().is_success(),
        "create graph: {}",
        made.status()
    );
    let me: Value = http
        .get(format!("{}/me/capabilities", gardend.url))
        .header("authorization", &bearer)
        .send()
        .unwrap()
        .json()
        .unwrap();
    let owner = me["subject"]
        .as_str()
        .expect("/me/capabilities names the owner");
    let door = format!("{}/o/{owner}/g/{DOOR_GRAPH}", gardend.url);
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let answer = http
            .get(format!("{door}/services/vehicle/g/{DOOR_GRAPH}/sessions"))
            .header("authorization", &bearer)
            .send()
            .unwrap();
        let status = answer.status();
        let body = answer.text().unwrap_or_default();
        if status.is_success() {
            break;
        }
        assert!(
            !body.contains("disabled in a single-graph"),
            "this gardend's door refuses service routes ({status} {body}): it predates the round-4 door (fcfe1ea)"
        );
        assert!(
            Instant::now() < deadline,
            "the door never answered: {status} {body}"
        );
        thread::sleep(Duration::from_millis(250));
    }
    let member = gardend.member_token();
    let member = member.header_value().to_string();

    // The host suite, straight at the door: 33 checks, two skipped (no unbound base under a door; a host with a
    // model).
    let suite = Command::new("node")
        .arg(repo_root().join("conformance/ride-host/run.mjs"))
        .arg("--base")
        .arg(format!("{door}/services/vehicle/g/{DOOR_GRAPH}"))
        .args([
            "--token",
            owner_key.header_value(),
            "--token2",
            &member,
            "--graph",
            DOOR_GRAPH,
        ])
        .output()
        .unwrap();
    let printed = String::from_utf8_lossy(&suite.stdout);
    assert!(
        suite.status.success() && printed.contains(" 0 fail, 0 harness error, 2 skip"),
        "the ride host suite at the door:\n{printed}"
    );

    // The unmodified client, told only the door and a member token.
    let home = gardend.dir.path().join("client-home");
    std::fs::create_dir_all(&home).unwrap();
    let listed = vehicle_at_door(&door, &member, &home, &["sessions", "--json"])
        .output()
        .unwrap();
    assert!(listed.status.success(), "{listed:?}");
    let mut ride = vehicle_at_door(
        &door,
        &member,
        &home,
        &["ride", "--new", "--client-id", "door-agent"],
    )
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .spawn()
    .unwrap();
    let mut stdin = ride.stdin.take().unwrap();
    let mut frames = std::io::BufRead::lines(std::io::BufReader::new(ride.stdout.take().unwrap()));
    let mut next = || -> Value { serde_json::from_str(&frames.next().unwrap().unwrap()).unwrap() };
    let ready = next();
    assert_eq!(ready["type"], "ready", "{ready}");
    assert_eq!(ready["session"]["graphId"], DOOR_GRAPH);
    let session_id = ready["session"]["sessionId"].as_str().unwrap().to_string();
    support::send_line(
        &mut stdin,
        r#"{"op":"prompt","requestId":"d1","text":"hello through the door"}"#,
    );
    assert_eq!(next()["type"], "command.accepted");
    let mut settled = false;
    for round in 0..20 {
        support::send_line(
            &mut stdin,
            &json!({"op": "watch", "requestId": format!("w{round}"), "waitMs": 2000}).to_string(),
        );
        let batch = next();
        if batch["value"]["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "run.settled")
        {
            settled = true;
            break;
        }
    }
    assert!(settled, "the run settled through the door");
    support::send_line(&mut stdin, r#"{"op":"inspect","requestId":"i1"}"#);
    let snapshot = next();
    assert_eq!(
        snapshot["value"]["transcript"][1]["text"],
        "faux heard: hello through the door"
    );
    drop(stdin);
    assert_eq!(next()["type"], "closed");
    assert!(ride.wait().unwrap().success());

    let chimed = vehicle_at_door(
        &door,
        &member,
        &home,
        &[
            "chime",
            &session_id,
            "--author",
            "Codex",
            "at",
            "the",
            "door",
        ],
    )
    .output()
    .unwrap();
    assert!(chimed.status.success(), "{chimed:?}");
    assert!(String::from_utf8_lossy(&chimed.stdout).starts_with("pending"));

    // The room in a terminal, at the door, streaming. (The room's credential is the member's own session's
    // owner: the member started it.)
    let token_file = gardend.dir.path().join("member-key.json");
    std::fs::write(&token_file, json!({"key": member}).to_string()).unwrap();
    let mut room = Tty::spawn(
        &door,
        &token_file,
        &["room", &session_id, "--client-id", "door-tty"],
    );
    room.wait_text("driver=you");
    room.wait_text("sse");
    room.wait_text("Codex");
    room.type_keys("the room at the door\r");
    room.wait_text("faux heard: the room at the door");
    room.frame("09-door-room");
    room.type_keys("\x03");
    let deadline = Instant::now() + Duration::from_secs(10);
    while room.child.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "the room did not leave");
        thread::sleep(Duration::from_millis(50));
    }
}

//! The ride host suite (`conformance/ride-host/run.mjs`), the contract in `docs/ride-protocol.md`, against this
//! repo's own host (`vehicle-host` with pi's faux model behind a gardend-shaped front), at a bare base and at a
//! door address, and against the reference host (`conformance/ride-host/reference-host/`, the no-model profile).
//! It needs `node`; without the TS workspace the vehicle-host test says SKIPPED.

mod support;

use std::process::Command;
use support::{FauxHost, GRAPH, MEMBER_TOKEN, OWNER_KEY, host_available, repo_root};

fn run_suite(base: &str) {
    run_suite_with(base, OWNER_KEY, MEMBER_TOKEN, &[], 1);
}

/// Run the suite; it must be all green with exactly `skips` skipped rows.
fn run_suite_with(base: &str, token: &str, token2: &str, extra: &[&str], skips: usize) {
    let output = Command::new("node")
        .arg(repo_root().join("conformance/ride-host/run.mjs"))
        .args([
            "--base", base, "--token", token, "--token2", token2, "--graph", GRAPH,
        ])
        .args(extra)
        .output()
        .expect("run node");
    let printed = String::from_utf8_lossy(&output.stdout);
    let summary = format!(" 0 fail, 0 harness error, {skips} skip");
    assert!(
        output.status.success() && printed.contains(&summary),
        "the ride host suite at {base}:\n{printed}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn the_ride_host_suite_passes_at_a_bare_base_and_at_a_door_address() {
    if !host_available("the_ride_host_suite_passes_at_a_bare_base_and_at_a_door_address") {
        return;
    }
    let host = FauxHost::start(true);
    run_suite(&format!("{}/services/vehicle/g/{GRAPH}", host.front_url));
    // A door address has no unbound form: one more skip.
    run_suite_with(
        &format!("{}/services/vehicle/g/{GRAPH}", host.door_url(GRAPH)),
        OWNER_KEY,
        MEMBER_TOKEN,
        &[],
        2,
    );
}

struct Reference(std::process::Child);

impl Drop for Reference {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn node_available(test: &str) -> bool {
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("SKIPPED {test}: node is not on PATH");
        return false;
    }
    true
}

/// Start the reference host with `store` (`memory` or `sqlite:<path>`) and run the suite at it.
fn suite_on_reference_host(store: &str) {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let _host = Reference(
        Command::new("node")
            .arg(repo_root().join("conformance/ride-host/reference-host/serve.mjs"))
            .args([
                "--port",
                &port.to_string(),
                "--token",
                "ref-one",
                "--token2",
                "ref-two",
            ])
            .args(["--store", store])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn the reference host"),
    );
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let base = format!("http://127.0.0.1:{port}/services/vehicle/g/{GRAPH}");
    run_suite_with(&base, "ref-one", "ref-two", &["--no-model"], 0);
}

#[test]
fn the_ride_host_suite_passes_on_the_reference_host() {
    if !node_available("the_ride_host_suite_passes_on_the_reference_host") {
        return;
    }
    suite_on_reference_host("memory");
}

#[test]
fn the_ride_host_suite_passes_on_the_reference_host_on_sqlite() {
    if !node_available("the_ride_host_suite_passes_on_the_reference_host_on_sqlite") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    suite_on_reference_host(&format!("sqlite:{}", dir.path().join("ride.db").display()));
}

/// `conformance/ride-host/durability.mjs`: SIGKILL and restart, idle, mid-write and with a long-poll waiting.
fn durability(host: &[&str]) {
    let output = Command::new("node")
        .arg(repo_root().join("conformance/ride-host/durability.mjs"))
        .args(host)
        .args(["--loops", "5"])
        .output()
        .expect("run node");
    let printed = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && printed.contains(" 0 fail, 0 harness error, 0 skip"),
        "durability {host:?}:\n{printed}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn the_sqlite_reference_host_survives_sigkill() {
    if !node_available("the_sqlite_reference_host_survives_sigkill") {
        return;
    }
    durability(&["--host", "reference"]);
}

/// A process group: wrangler, its inner node and workerd. Dropped, the whole group gets SIGKILL (they do not all
/// stop on a TERM to the leader).
/// A child leading its own process group: dropping it SIGKILLs the whole group (wrangler, its node child and
/// workerd) and waits until no process of the group is left. procps `kill` needs `--` before a negative pid
/// (a process group); without it the group is not signalled and the leader's wait never returns.
struct Group(std::process::Child);

impl Drop for Group {
    fn drop(&mut self) {
        let group = format!("-{}", self.0.id());
        let _ = Command::new("kill")
            .args(["-s", "KILL", "--", &group])
            .status();
        let _ = self.0.wait();
        for _ in 0..100 {
            let alive = Command::new("kill")
                .args(["-s", "0", "--", &group])
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success());
            if !alive {
                return;
            }
            let _ = Command::new("kill")
                .args(["-s", "KILL", "--", &group])
                .status();
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        eprintln!("process group {group} outlived SIGKILL for 10 s");
    }
}

/// The Durable Object host under the local Workers runtime; needs `pnpm install` in its directory.
fn worker_host_installed(test: &str) -> bool {
    let wrangler = repo_root().join("conformance/ride-host/worker-host/node_modules/.bin/wrangler");
    if !wrangler.exists() {
        eprintln!(
            "SKIPPED {test}: pnpm install in conformance/ride-host/worker-host (the local Workers runtime)"
        );
        return false;
    }
    node_available(test)
}

#[test]
fn the_durable_object_host_passes_the_suite_and_survives_sigkill() {
    if !worker_host_installed("the_durable_object_host_passes_the_suite_and_survives_sigkill") {
        return;
    }
    // The suite, against `wrangler dev --local` on a temporary state directory.
    let dir = tempfile::tempdir().unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut command = Command::new(
        repo_root().join("conformance/ride-host/worker-host/node_modules/.bin/wrangler"),
    );
    command
        .current_dir(repo_root().join("conformance/ride-host/worker-host"))
        .args([
            "dev",
            "--local",
            "--ip",
            "127.0.0.1",
            "--port",
            &port.to_string(),
        ])
        .arg("--persist-to")
        .arg(dir.path())
        .args(["--var", "RIDE_TOKENS:ref-one=token:1,ref-two=token:2"])
        .args([
            "--show-interactive-dev-session=false",
            "--log-level",
            "warn",
        ])
        .env("WRANGLER_SEND_METRICS", "false")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Its own process group, so the drop below ends wrangler and the runtime it starts.
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let host = Group(command.spawn().expect("spawn wrangler"));
    let base = format!("http://127.0.0.1:{port}/services/vehicle/g/{GRAPH}");
    let health = format!("http://127.0.0.1:{port}/services/vehicle/health");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    // A short timeout per probe: wrangler accepts connections before the Worker is ready to answer them.
    let probe = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .no_proxy()
        .build()
        .unwrap();
    while !probe
        .get(&health)
        .send()
        .is_ok_and(|r| r.status().is_success())
    {
        assert!(
            std::time::Instant::now() < deadline,
            "wrangler dev did not start"
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    run_suite_with(&base, "ref-one", "ref-two", &["--no-model"], 0);
    drop(host);
    durability(&["--host", "worker"]);
}

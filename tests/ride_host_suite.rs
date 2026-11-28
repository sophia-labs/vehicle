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

#[test]
fn the_ride_host_suite_passes_on_the_reference_host() {
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("SKIPPED the_ride_host_suite_passes_on_the_reference_host: node is not on PATH");
        return;
    }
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
            .stdout(std::process::Stdio::null())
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

//! The ride host suite (`conformance/ride-host/run.mjs`), the contract in `docs/ride-protocol.md`, against this
//! repo's own host (`vehicle-host` with pi's faux model behind a gardend-shaped front), at a bare base and at a
//! door address. It needs `node`; without the TS workspace the test says SKIPPED.

mod support;

use std::process::Command;
use support::{FauxHost, GRAPH, MEMBER_TOKEN, OWNER_KEY, host_available, repo_root};

fn run_suite(base: &str) {
    let output = Command::new("node")
        .arg(repo_root().join("conformance/ride-host/run.mjs"))
        .args([
            "--base",
            base,
            "--token",
            OWNER_KEY,
            "--token2",
            MEMBER_TOKEN,
            "--graph",
            GRAPH,
        ])
        .output()
        .expect("run node");
    let printed = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && printed.contains(" 0 fail, 0 harness error, 0 skip"),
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
    run_suite(&format!(
        "{}/services/vehicle/g/{GRAPH}",
        host.door_url(GRAPH)
    ));
}

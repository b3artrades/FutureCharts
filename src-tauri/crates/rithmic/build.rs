//! Compiles Rithmic's R|Protocol `.proto` files (from Rithmic's SDK, which may not be
//! redistributed) into Rust with prost. protox parses them, so no `protoc` is needed.
//!
//! Where the protos are looked for, first found wins:
//! 1. `RITHMIC_PROTO_DIR` (the SDK's `proto/` folder, e.g. `~/Downloads/0.91.0.0/proto`);
//! 2. this crate's `proto/` folder (git-ignored).
//!
//! Without them the crate still builds, as an empty shell: `rithmic::AVAILABLE` is false and
//! the app hides its Rithmic data source.

use std::path::PathBuf;

/// The protos this crate uses (template ids in `src/proto.rs`).
const PROTOS: &[&str] = &[
    "request_login",
    "response_login",
    "request_logout",
    "response_logout",
    "request_heartbeat",
    "response_heartbeat",
    "request_rithmic_system_info",
    "response_rithmic_system_info",
    "request_rithmic_system_gateway_info",
    "response_rithmic_system_gateway_info",
    "request_reference_data",
    "response_reference_data",
    "reject",
    "forced_logout",
    "request_market_data_update",
    "response_market_data_update",
    "request_search_symbols",
    "response_search_symbols",
    "request_front_month_contract",
    "response_front_month_contract",
    "front_month_contract_update",
    "request_depth_by_order_snapshot",
    "response_depth_by_order_snapshot",
    "request_depth_by_order_updates",
    "response_depth_by_order_updates",
    "last_trade",
    "best_bid_offer",
    "order_book",
    "depth_by_order",
    "request_time_bar_replay",
    "response_time_bar_replay",
    "request_tick_bar_replay",
    "response_tick_bar_replay",
    "request_time_bar_update",
    "response_time_bar_update",
    "time_bar",
    "tick_bar",
    "request_resume_bars",
    "response_resume_bars",
];

fn main() {
    println!("cargo::rustc-check-cfg=cfg(rithmic_proto)");
    println!("cargo::rerun-if-env-changed=RITHMIC_PROTO_DIR");
    println!("cargo::rerun-if-changed=build.rs");
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let dir = match std::env::var_os("RITHMIC_PROTO_DIR") {
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => manifest.join("proto"),
    };
    let missing: Vec<&str> = PROTOS.iter().copied().filter(|p| !dir.join(format!("{p}.proto")).is_file()).collect();
    if !missing.is_empty() {
        if dir.is_dir() {
            println!("cargo::rerun-if-changed={}", dir.display());
        }
        println!(
            "cargo::warning=Rithmic protos not found in {} ({} of {} missing, e.g. {}.proto): building without Rithmic. Copy the SDK's proto/ files there or set RITHMIC_PROTO_DIR.",
            dir.display(),
            missing.len(),
            PROTOS.len(),
            missing[0]
        );
        println!("cargo::metadata=available=0");
        return;
    }
    let files: Vec<String> = PROTOS.iter().map(|p| format!("{p}.proto")).collect();
    for f in &files {
        println!("cargo::rerun-if-changed={}", dir.join(f).display());
    }
    let fds = protox::compile(&files, [&dir]).unwrap_or_else(|e| panic!("Rithmic protos in {} don't compile: {e}", dir.display()));
    prost_build::Config::new().compile_fds(fds).unwrap_or_else(|e| panic!("generating Rust for the Rithmic protos: {e}"));
    println!("cargo::rustc-cfg=rithmic_proto");
    println!("cargo::metadata=available=1");
}

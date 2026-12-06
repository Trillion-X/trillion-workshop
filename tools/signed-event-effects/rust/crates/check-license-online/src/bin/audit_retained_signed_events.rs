//! Aggregate-only, public-key-only audit. No path or authority arguments.
use std::io::{self, Read, Write};
use std::process::ExitCode;

use check_license_online::retained_event_audit::{audit_json, MAX_INPUT_BYTES};
use clap::Parser;
use serde_json::json;

#[derive(Parser)]
#[command(name = "audit-retained-signed-events",
    about = "Read one bounded JSON envelope from stdin and report only signature/index compatibility counts. No admission, private-key access, file access, network or writes.")]
struct Arguments {}

fn main() -> ExitCode {
    Arguments::parse();
    let mut bytes = Vec::new();
    if io::stdin().lock().take((MAX_INPUT_BYTES + 1) as u64).read_to_end(&mut bytes).is_err() {
        return answer(json!({ "error": { "code": "audit_input_read_failed" } }), false);
    }
    match audit_json(&bytes) {
        Ok(result) => answer(json!({ "result": result }), true),
        Err(error) => answer(json!({ "error": { "code": error.code() } }), false),
    }
}

fn answer(value: serde_json::Value, success: bool) -> ExitCode {
    let mut output = io::stdout().lock();
    if serde_json::to_writer(&mut output, &value).is_err() || output.write_all(b"\n").is_err() {
        return ExitCode::from(2);
    }
    if success { ExitCode::SUCCESS } else { ExitCode::from(2) }
}

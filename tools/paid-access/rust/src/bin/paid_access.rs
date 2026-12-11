//! `paid-access`: one JSON request on stdin
//! `{subject, effects, offers, lifecycle, now_ms, grants?, manual_grant_subject?,
//! include_effect_grants?, require_subject_scope?, problems?}`, one JSON answer on
//! stdout: what the buyer holds (`held_access_refs`, `holds: [{access_ref, until_ms}]`,
//! episodes, limits, ...) and `next_change_ms`, the earliest future time any of it
//! changes. A refusal is `{"error": message}` on stdout with exit status 1.
use std::io::{self, Read, Write};
use std::process::ExitCode;

use anyhow::{Context, Result};
use paid_access::fold::{held_access, AccessRequest};
use serde_json::{json, Value};

fn answer() -> Result<Value> {
    let mut bytes = Vec::new();
    io::stdin().read_to_end(&mut bytes).context("read the request")?;
    let request: AccessRequest = serde_json::from_slice(&bytes).context("read the request as JSON")?;
    held_access(&request)
}

fn main() -> ExitCode {
    let (body, status) = match answer() {
        Ok(answer) => (answer, ExitCode::SUCCESS),
        Err(error) => (json!({ "error": format!("{error:#}") }), ExitCode::FAILURE),
    };
    let mut out = io::stdout().lock();
    if writeln!(out, "{body}").is_err() { return ExitCode::FAILURE; }
    status
}

//! Exercise the real CLI startup before it can read attached fields, call Names or send file bytes.
//! These failures use only private test fixtures. They preserve exit 1 and never expose fixture paths/content.
use serde_json::Value;
use std::{path::Path, process::Command};

fn failed_start(state: &Path, settings: Option<&Path>) -> Value {
    let mut command = Command::new(env!("CARGO_BIN_EXE_live-namespace"));
    command.args(["send-files", "--one", "--state"]).arg(state);
    if let Some(settings) = settings { command.arg("--settings").arg(settings); }
    let output = command.output().expect("the actual CLI starts");
    assert_eq!(output.status.code(), Some(1), "startup remains a nonzero failure");
    assert!(output.stdout.is_empty(), "a startup failure must not become a successful sender answer");
    let stderr = String::from_utf8(output.stderr).unwrap();
    for private in ["synthetic-credential", "/private/", "private.invalid", "DO-NOT-PRINT", state.to_str().unwrap()] {
        assert!(!stderr.contains(private), "startup leaked a fixture value: {stderr}");
    }
    if let Some(settings) = settings { assert!(!stderr.contains(settings.to_str().unwrap())); }
    let answer: Value = serde_json::from_str(stderr.trim().strip_prefix("live-namespace: ").expect("the original CLI error prefix is kept")).unwrap();
    assert_eq!(answer["code"], "namespace_unavailable");
    assert_eq!(answer["operation"], "send-files");
    assert!(answer.get("outcome").is_none());
    answer
}

#[test]
fn sender_startup_actual_settings_failure_keeps_nonzero_and_no_private_text() {
    let folder = tempfile::tempdir().unwrap();
    let settings = folder.path().join("synthetic-credential-DO-NOT-PRINT.json");
    std::fs::write(&settings, b"not-json synthetic-credential-DO-NOT-PRINT /private/account/file https://private.invalid/key").unwrap();
    let state = folder.path().join("uncreated-state");
    let answer = failed_start(&state, Some(&settings));
    assert_eq!(answer["stage"], "settings");
    assert_eq!(answer["cause"], serde_json::json!({"kind": "settings"}));
    assert!(!state.exists(), "settings refusal precedes state and attached fields");
}

#[test]
fn sender_startup_actual_state_failure_keeps_the_os_kind_and_never_opens_credentials() {
    let folder = tempfile::tempdir().unwrap();
    let blocker = folder.path().join("synthetic-credential-DO-NOT-PRINT");
    std::fs::write(&blocker, b"preserve this existing file").unwrap();
    let state = blocker.join("state");
    let answer = failed_start(&state, None);
    assert_eq!(answer["stage"], "state_create");
    assert_eq!(answer["cause"]["kind"], "io");
    assert_eq!(answer["cause"]["io_kind"], "NotADirectory");
    assert_eq!(answer["cause"]["os_code"], libc::ENOTDIR);
    assert_eq!(std::fs::read(&blocker).unwrap(), b"preserve this existing file");
}

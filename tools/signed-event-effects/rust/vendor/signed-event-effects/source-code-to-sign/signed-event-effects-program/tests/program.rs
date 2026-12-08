use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use bitfield_crypto::Ed25519Signature;
use serde_json::{Value, json};

fn run(request: &[u8], env: &[(&str, &str)]) -> (bool, Value) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_signed-event-effects"))
        .env_clear()
        .envs(env.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    // A refused oversized request may close stdin before every byte is written.
    let _ = stdin.write_all(request);
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(output.status.success(), answer["ok"] == json!(true));
    (output.status.success(), answer)
}

fn ask(request: Value) -> (bool, Value) {
    run(request.to_string().as_bytes(), &[])
}

fn seed(byte: u8) -> String {
    hex::encode([byte; 32])
}

fn public_key(byte: u8) -> String {
    Ed25519Signature::public_key_from_private(&seed(byte)).unwrap()
}

/// A seed file in this test binary's own scratch folder.
fn seed_file(byte: u8) -> PathBuf {
    let folder = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let path = folder.join(format!("seed-{byte}-{}", std::process::id()));
    std::fs::write(&path, seed(byte)).unwrap();
    path
}

fn payload(event_id: &str, facts: Value) -> Value {
    json!({
        "event_id": event_id,
        "namespace": "space-a",
        "occurred_at": "2026-12-07T00:00:00Z",
        "idempotency_key": event_id,
        "supersedes": [],
        "facts": facts,
    })
}

fn rules(signer_id: &str, public_key_hex: &str) -> Value {
    json!({
        "authorities": [{"signer_id": signer_id, "public_key_hex": public_key_hex, "namespaces": ["space-a"]}],
        "reject": [],
        "emit": [{
            "rule_id": "joined",
            "selectors": [{"alias": "a", "relation": "gives", "attributes": {}}, {"alias": "b", "relation": "takes", "attributes": {}}],
            "predicates": [{"op": "equal",
                "left": {"alias": "a", "field": {"field": "object"}},
                "right": {"alias": "b", "field": {"field": "subject"}}}],
            "effects": [{
                "effect_id": [{"source": "literal", "value": "joined"}, {"source": "field", "value_ref": {"alias": "a", "field": {"field": "subject"}}}],
                "kind": "joined",
                "subject": {"source": "field", "value_ref": {"alias": "a", "field": {"field": "subject"}}},
                "object": {"source": "field", "value_ref": {"alias": "b", "field": {"field": "object"}}},
                "material": {}
            }]
        }]
    })
}

fn sign_from_file(signer_id: &str, file: &Path, payload: Value) -> Value {
    let (ok, answer) =
        ask(json!({"op": "sign", "signer_id": signer_id, "seed_file": file, "payload": payload}));
    assert!(ok, "{answer}");
    answer["result"]["signed_event"].clone()
}

fn two_payloads() -> [Value; 2] {
    [
        payload(
            "event-1",
            json!([{"fact_id": "f1", "subject": "x", "relation": "gives", "object": "y", "attributes": {}}]),
        ),
        payload(
            "event-2",
            json!([{"fact_id": "f2", "subject": "y", "relation": "takes", "object": "z", "attributes": {}}]),
        ),
    ]
}

#[test]
fn signed_events_admit_and_verify_to_the_same_effects() {
    let file = seed_file(9);
    let events = two_payloads().map(|payload| sign_from_file("signer-a", &file, payload));
    let rules = rules("signer-a", &public_key(9));

    let (ok, admitted) = ask(json!({"op": "admit", "rules": rules, "events": events}));
    assert!(ok, "{admitted}");
    let (ok, verified) = ask(json!({"op": "verify", "rules": rules, "events": events}));
    assert!(ok, "{verified}");

    assert_eq!(admitted["result"], verified["result"]);
    let effects = admitted["result"]["effects"].as_array().unwrap();
    assert_eq!(effects.len(), 1);
    assert_eq!(effects[0]["effect_id"], "joined:x");
    assert_eq!(
        effects[0]["source_event_ids"],
        json!(["event-1", "event-2"])
    );
    assert!(
        effects[0]["proof"]["rule_set_hash"]
            .as_str()
            .unwrap()
            .starts_with("1f:")
    );
}

#[test]
fn a_signature_made_elsewhere_over_bytes_to_sign_is_admitted() {
    let file = seed_file(9);
    let from_program = two_payloads().map(|payload| sign_from_file("signer-a", &file, payload));
    let from_elsewhere = two_payloads().map(|payload| {
        let (ok, answer) = ask(json!({"op": "bytes-to-sign", "payload": payload}));
        assert!(ok, "{answer}");
        let bytes = hex::decode(answer["result"]["bytes_hex"].as_str().unwrap()).unwrap();
        // Stands for any outside signer holding the key (a vault, a hardware key).
        let signature_hex = Ed25519Signature::sign(&bytes, &seed(9)).unwrap();
        json!({"payload": payload, "proof": {"signer_id": "signer-a", "signature_hex": signature_hex}})
    });
    assert_eq!(from_elsewhere, from_program);

    let rules = rules("signer-a", &public_key(9));
    let (ok, admitted) = ask(json!({"op": "admit", "rules": rules, "events": from_elsewhere}));
    assert!(ok, "{admitted}");
    assert_eq!(admitted["result"]["effects"].as_array().unwrap().len(), 1);

    let (ok, rule_bytes) = ask(json!({"op": "bytes-to-sign", "rules": rules}));
    assert!(ok, "{rule_bytes}");
    let bytes = hex::decode(rule_bytes["result"]["bytes_hex"].as_str().unwrap()).unwrap();
    let signed_rules = json!({"rules": rules, "proof": {"signer_id": "owner",
        "signature_hex": Ed25519Signature::sign(&bytes, &seed(5)).unwrap()}});
    let (ok, by_owner) = ask(json!({"op": "verify", "signed_rules": signed_rules,
        "owner_public_key_hex": public_key(5), "events": from_elsewhere}));
    assert!(ok, "{by_owner}");
    assert_eq!(by_owner["result"], admitted["result"]);
}

#[test]
fn the_seed_field_and_the_seed_file_sign_identically() {
    let file = seed_file(9);
    let [first, _] = two_payloads();
    let from_file = sign_from_file("signer-a", &file, first.clone());
    let (ok, from_field) = run(
        json!({"op": "sign", "signer_id": "signer-a", "seed_env_name": "SEED_FIELD", "payload": first})
            .to_string()
            .as_bytes(),
        &[("SEED_FIELD", &seed(9))],
    );
    assert!(ok, "{from_field}");
    assert_eq!(from_field["result"]["signed_event"], from_file);
    assert!(
        !from_field.to_string().contains(&seed(9)),
        "no answer carries the seed"
    );

    let (ok, unset) = ask(
        json!({"op": "sign", "signer_id": "s", "seed_env_name": "UNSET_FIELD", "payload": payload("p", json!([]))}),
    );
    assert!(!ok);
    assert_eq!(
        unset["error"]["code"],
        "SIGNED_EVENT_EFFECTS_SIGNER_SEED_UNREADABLE"
    );
}

#[test]
fn signed_rules_are_refused_unless_the_named_owner_signed_them() {
    let file = seed_file(9);
    let owner = seed_file(5);
    let events = two_payloads().map(|payload| sign_from_file("signer-a", &file, payload));
    let (ok, signed) = ask(
        json!({"op": "sign", "signer_id": "owner", "seed_file": owner,
        "rules": rules("signer-a", &public_key(9))}),
    );
    assert!(ok, "{signed}");
    let signed_rules = &signed["result"]["signed_rules"];

    let (ok, by_owner) = ask(json!({"op": "admit", "signed_rules": signed_rules,
        "owner_public_key_hex": public_key(5), "events": events}));
    assert!(ok, "{by_owner}");
    assert_eq!(by_owner["result"]["effects"].as_array().unwrap().len(), 1);

    for op in ["admit", "verify"] {
        let (ok, refused) = ask(json!({"op": op, "signed_rules": signed_rules,
            "owner_public_key_hex": public_key(6), "events": events}));
        assert!(!ok);
        assert_eq!(
            refused["error"]["code"],
            "SIGNED_EVENT_EFFECTS_RULE_GRAPH_SIGNATURE_INVALID"
        );
    }
    let (ok, unnamed) = ask(json!({"op": "admit", "signed_rules": signed_rules, "events": events}));
    assert!(!ok);
    assert_eq!(
        unnamed["error"]["code"],
        "SIGNED_EVENT_EFFECTS_REQUEST_INVALID"
    );
}

#[test]
fn core_refusals_keep_their_codes() {
    let file = seed_file(9);
    let other = seed_file(7);
    let rules = rules("signer-a", &public_key(9));
    let stranger = sign_from_file("signer-b", &other, payload("event-1", json!([])));
    let (ok, unknown) = ask(json!({"op": "admit", "rules": rules, "events": [stranger]}));
    assert!(!ok);
    assert_eq!(
        unknown["error"]["code"],
        "SIGNED_EVENT_EFFECTS_SIGNER_UNKNOWN"
    );

    let first = sign_from_file("signer-a", &file, payload("event-1", json!([])));
    let mut changed = payload("event-2", json!([]));
    changed["idempotency_key"] = json!("event-1");
    let second = sign_from_file("signer-a", &file, changed);
    let (ok, conflict) = ask(json!({"op": "admit", "rules": rules, "events": [first, second]}));
    assert!(!ok);
    assert_eq!(
        conflict["error"]["code"],
        "SIGNED_EVENT_EFFECTS_IDEMPOTENCY_CONFLICT"
    );
}

#[test]
fn malformed_and_ambiguous_requests_are_refused() {
    for request in [
        json!({"op": "no-such-op"}),
        json!({"op": "admit", "events": [], "unexpected": true}),
        json!({"op": "bytes-to-sign"}),
        json!({"op": "sign", "signer_id": "s", "seed_file": "/a", "seed_env_name": "B", "payload": payload("p", json!([]))}),
        json!({"op": "sign", "signer_id": "s", "payload": payload("p", json!([]))}),
        json!({"op": "sign", "signer_id": "s", "seed_file": "relative", "payload": payload("p", json!([]))}),
        json!({"op": "sign", "signer_id": "s", "seed_env_name": "1BAD", "payload": payload("p", json!([]))}),
    ] {
        let (ok, answer) = ask(request.clone());
        assert!(!ok, "{request}");
        assert_eq!(
            answer["error"]["code"], "SIGNED_EVENT_EFFECTS_REQUEST_INVALID",
            "{request}"
        );
    }
    let (ok, answer) = run(b"{not json", &[]);
    assert!(!ok);
    assert_eq!(
        answer["error"]["code"],
        "SIGNED_EVENT_EFFECTS_REQUEST_INVALID"
    );
}

#[test]
fn a_request_over_the_original_bound_is_refused() {
    // The bound the original stdin program kept: signed_commerce.rs:27.
    let bound = 1024 * 1024;
    let (ok, answer) = run(&vec![b' '; bound + 1], &[]);
    assert!(!ok);
    assert_eq!(
        answer["error"]["code"],
        "SIGNED_EVENT_EFFECTS_REQUEST_TOO_LARGE"
    );
    let mut at_bound = json!({"op": "admit", "rules": {}, "events": []})
        .to_string()
        .into_bytes();
    at_bound.resize(bound, b' ');
    let (ok, answer) = run(&at_bound, &[]);
    assert!(ok, "{answer}");
}

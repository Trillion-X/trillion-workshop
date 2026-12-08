//! Golden outputs produced by the JS owner (generate_commerce_access_parity.mjs,
//! moved with this fixture from check-license-online), not a second handwritten
//! implementation. The fixture's inputs name no kind lists, because the JS owner
//! held them as constants; each case's lifecycle row is given those constants as
//! DATA here, so the fixture also proves the lists reproduce the old behaviour.
use paid_access::fold::{held_access, AccessRequest};
use serde_json::{json, Map, Value};

/// The JS owner's constants (read-granted-access-refs.ts LICENSE_ACCESS_KIND,
/// TERMINAL_KINDS; effect-lifecycle.mjs ONCE_TIMINGS), now lifecycle DATA.
fn with_kind_lists(lifecycle: &Value) -> Value {
    let mut lifecycle = lifecycle.clone();
    if let Some(row) = lifecycle.as_object_mut() {
        row.insert("grants_access_kinds".into(), json!(["license_access"]));
        row.insert("ends_access_kinds".into(), json!(["revoke", "refund", "supersede"]));
        row.insert("once_payment_timings".into(), json!(["one_time", "one-time", "free"]));
    }
    lifecycle
}

fn request(case: &Value) -> AccessRequest {
    let input = &case["input"];
    let mut row = Map::new();
    row.insert("subject".into(), case["subject"].clone());
    row.insert("effects".into(), case["effects"].clone());
    for (from, to) in [("nowMs", "now_ms"), ("offers", "offers"), ("grants", "grants"),
        ("manualGrantSubject", "manual_grant_subject"), ("includeEffectGrants", "include_effect_grants"),
        ("requireSubjectScope", "require_subject_scope"), ("problems", "problems")] {
        if let Some(value) = input.get(from) { row.insert(to.into(), value.clone()); }
    }
    row.insert("lifecycle".into(), with_kind_lists(&input["lifecycle"]));
    serde_json::from_value(Value::Object(row)).unwrap()
}

#[test]
fn native_access_fold_matches_the_js_owner() {
    let fixture: Value = serde_json::from_str(include_str!("../../test/fixtures/commerce_access_parity.json")).unwrap();
    assert_eq!(fixture["source"]["commit"], "6a1898260725de10c91ec5d19595c3c12c26b5ea");
    assert_eq!(fixture["oracle"]["collator"], json!({
        "locale": "en-US", "usage": "sort", "sensitivity": "variant",
        "ignorePunctuation": false, "collation": "default", "numeric": false,
        "caseFirst": "false",
    }), "The oracle's runtime collation must match the explicit Rust preferences.");
    let cases = fixture["cases"].as_array().expect("parity cases");
    assert_eq!(cases.len(), 49);
    let mut successes = 0;
    let mut refusals = 0;
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let result = held_access(&request(case));
        if let Some(expected) = case.get("error") {
            let error = result.expect_err(name);
            assert_eq!(error.to_string(), expected.as_str().unwrap(), "{name}");
            refusals += 1;
        } else {
            let mut answer = result.unwrap_or_else(|error| panic!("{name}: {error}"));
            let row = answer.as_object_mut().unwrap();
            // Added by this owner; the JS owner had no clock answer.
            assert!(row.remove("holds").is_some() && row.contains_key("next_change_ms"), "{name}");
            row.remove("next_change_ms");
            assert_eq!(answer, case["expected"], "{name}");
            successes += 1;
        }
    }
    assert_eq!((successes, refusals), (46, 3));
}

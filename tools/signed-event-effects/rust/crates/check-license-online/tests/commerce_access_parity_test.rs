//! Golden outputs produced by the exact previous Workshop owner, not a second
//! handwritten implementation of the entitlement fold.
use check_license_online::commerce_access::{held_access_from_effects, AccessInput};
use serde_json::Value;
use signed_event_effects::EffectRecord;

#[test]
fn native_access_fold_matches_the_existing_owner() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/commerce_access_parity.json")).unwrap();
    assert_eq!(fixture["source"]["commit"], "6a1898260725de10c91ec5d19595c3c12c26b5ea");
    assert_eq!(fixture["oracle"]["collator"], serde_json::json!({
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
        let input: AccessInput = serde_json::from_value(case["input"].clone()).unwrap();
        let effects: Vec<EffectRecord> = serde_json::from_value(case["effects"].clone()).unwrap();
        let result = held_access_from_effects(case["subject"].as_str().unwrap(), &effects, &input);
        if let Some(expected) = case.get("error") {
            let error = result.expect_err(name);
            assert_eq!(error.to_string(), expected.as_str().unwrap(), "{name}");
            refusals += 1;
        } else {
            assert_eq!(result.unwrap_or_else(|error| panic!("{name}: {error}")), case["expected"], "{name}");
            successes += 1;
        }
    }
    assert_eq!((successes, refusals), (46, 3));
}

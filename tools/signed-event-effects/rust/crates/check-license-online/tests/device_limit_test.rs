use serde_json::Value;
use signed_event_effects::{EffectRecord, Evaluation, HashProof};
use std::collections::BTreeMap;

fn create_test_effect(
    effect_id: &str,
    account_id: &str,
    device_hash: &str,
    max_devices: u64,
) -> EffectRecord {
    let mut material = BTreeMap::new();
    material.insert(
        "license_account_id".to_string(),
        Value::String(account_id.to_string()),
    );
    material.insert(
        "device_public_key_hash".to_string(),
        Value::String(device_hash.to_string()),
    );
    material.insert(
        "activation_id".to_string(),
        Value::String("test-activation".to_string()),
    );
    material.insert(
        "grant_id".to_string(),
        Value::String("test-grant".to_string()),
    );
    material.insert(
        "manifest_hash".to_string(),
        Value::String(format!("1f:{}", "a".repeat(64))),
    );
    material.insert(
        "resource_id".to_string(),
        Value::String("test-product".to_string()),
    );
    material.insert("revocation_epoch".to_string(), Value::Number(3.into()));
    material.insert("max_devices".to_string(), Value::Number(max_devices.into()));

    EffectRecord {
        effect_id: effect_id.to_string(),
        rule_id: "test-rule".to_string(),
        kind: "test-lease".to_string(),
        source_event_ids: vec!["test-event".to_string()],
        subject: Some("account:test".to_string()),
        object: None,
        material,
        proof: HashProof {
            canonical_hash: "test-proof-hash".to_string(),
            rule_set_hash: None,
        },
    }
}

#[test]
fn test_device_limit_allows_up_to_max_devices() {
    let account_id = "test-account";
    let max_devices = 3u64;

    let mut effects = vec![];
    for i in 0..max_devices {
        effects.push(create_test_effect(
            &format!("effect-{}", i),
            account_id,
            &format!("device-hash-{}", i),
            max_devices,
        ));
    }

    let evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: effects.clone(),
    };

    // All max_devices should be allowed to request their own device
    for i in 0..max_devices {
        let device_hash = format!("device-hash-{}", i);
        let is_allowed =
            is_device_limit_check_pass(&evaluation, account_id, &device_hash, max_devices);
        assert!(is_allowed, "Device {} should be allowed within limit", i);
    }
}

#[test]
fn test_device_limit_rejects_new_device_over_limit() {
    let account_id = "test-account";
    let max_devices = 2u64;

    let mut effects = vec![];
    for i in 0..max_devices {
        effects.push(create_test_effect(
            &format!("effect-{}", i),
            account_id,
            &format!("device-hash-{}", i),
            max_devices,
        ));
    }

    let evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: effects.clone(),
    };

    // A new device beyond the limit should be rejected
    let new_device_hash = "device-hash-new";
    let is_allowed =
        is_device_limit_check_pass(&evaluation, account_id, new_device_hash, max_devices);
    assert!(
        !is_allowed,
        "New device should be rejected when limit is reached"
    );
}

#[test]
fn test_device_limit_allows_existing_device_reactivation() {
    let account_id = "test-account";
    let max_devices = 2u64;

    let mut effects = vec![];
    for i in 0..max_devices {
        effects.push(create_test_effect(
            &format!("effect-{}", i),
            account_id,
            &format!("device-hash-{}", i),
            max_devices,
        ));
    }

    let evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: effects.clone(),
    };

    // Re-activating an existing device should be allowed (idempotent)
    let existing_device_hash = "device-hash-0";
    let is_allowed =
        is_device_limit_check_pass(&evaluation, account_id, existing_device_hash, max_devices);
    assert!(is_allowed, "Existing device reactivation should be allowed");
}

#[test]
fn test_device_limit_frees_slot_with_revoked_device() {
    let account_id = "test-account";
    let max_devices = 2u64;

    // Create effects for 2 devices
    let effects = vec![
        create_test_effect("effect-0", account_id, "device-hash-0", max_devices),
        create_test_effect("effect-1", account_id, "device-hash-1", max_devices),
    ];

    let evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: effects.clone(),
    };

    // With 2 active devices at max_devices=2, a new device should be rejected
    let new_device_hash = "device-hash-new";
    let is_allowed_before =
        is_device_limit_check_pass(&evaluation, account_id, new_device_hash, max_devices);
    assert!(
        !is_allowed_before,
        "New device should be rejected when limit is reached"
    );

    // Simulate revocation: remove one device from the effects
    let updated_effects = vec![create_test_effect(
        "effect-0",
        account_id,
        "device-hash-0",
        max_devices,
    )];

    let updated_evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects: updated_effects,
    };

    // Now a new device should be allowed (1 active < 2 max)
    let is_allowed_after = is_device_limit_check_pass(
        &updated_evaluation,
        account_id,
        new_device_hash,
        max_devices,
    );
    assert!(
        is_allowed_after,
        "New device should be allowed after revocation frees a slot"
    );
}

#[test]
fn test_device_limit_separates_by_account() {
    let account1 = "account-1";
    let account2 = "account-2";
    let max_devices = 2u64;

    let mut effects = vec![];
    // 2 devices for account1
    for i in 0..max_devices {
        effects.push(create_test_effect(
            &format!("effect-a1-{}", i),
            account1,
            &format!("device-a1-{}", i),
            max_devices,
        ));
    }
    // 1 device for account2
    effects.push(create_test_effect(
        "effect-a2-0",
        account2,
        "device-a2-0",
        max_devices,
    ));

    let evaluation = Evaluation {
        event_hashes: BTreeMap::new(),
        superseded_events: BTreeMap::new(),
        effects,
    };

    // Account1 at limit: new device should be rejected
    let new_device_a1 = "device-a1-new";
    let is_allowed_a1 =
        is_device_limit_check_pass(&evaluation, account1, new_device_a1, max_devices);
    assert!(!is_allowed_a1, "Account1 should be at limit");

    // Account2 below limit: new device should be allowed
    let new_device_a2 = "device-a2-new";
    let is_allowed_a2 =
        is_device_limit_check_pass(&evaluation, account2, new_device_a2, max_devices);
    assert!(is_allowed_a2, "Account2 should be below limit");
}

// Helper function to simulate the device limit check logic
fn is_device_limit_check_pass(
    evaluation: &Evaluation,
    account_id: &str,
    device_hash: &str,
    max_devices: u64,
) -> bool {
    let mut active_device_hashes = std::collections::HashSet::new();

    for effect in &evaluation.effects {
        // Only consider matching account
        if !matches!(effect.material.get("license_account_id"), Some(Value::String(id)) if id == account_id)
        {
            continue;
        }

        // Extract device hash
        let device = match effect.material.get("device_public_key_hash") {
            Some(serde_json::Value::String(hash)) if !hash.trim().is_empty() => {
                hash.trim().to_string()
            }
            _ => continue,
        };

        active_device_hashes.insert(device);
    }

    // Check if requesting device is already active (idempotent)
    let is_existing_device = active_device_hashes.contains(device_hash);

    // Allow if existing device or if we haven't hit the limit
    is_existing_device || active_device_hashes.len() < max_devices as usize
}

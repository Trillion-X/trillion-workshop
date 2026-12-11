//! Read-only compatibility audit for the retained legacy client store.
//!
//! The legacy encoder is a faithful port of send-signed-event-authority-request.ts
//! (source identity recorded in read-data/retained-event-audit-provenance.json).
//! It preserves timestamp TEXT and JavaScript number/key-order semantics.
//! It does not replace the unchanged signed-event-effects canonical serializer,
//! admit events, load policy, evaluate effects, read keys, or write state.

use std::collections::{BTreeMap, BTreeSet};

use bitfield_crypto::signature::Ed25519Signature;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use signed_event_effects::{canonical_bytes, EventPayload};

pub const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_EVENTS: usize = 5_000;
const MAX_EFFECTS: usize = 20_000;
const MAX_INDEX_ENTRIES: usize = 10_000;
const MAX_JSON_DEPTH: usize = 32;
const MAX_JSON_NODES: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditError {
    InputTooLarge,
    InvalidJson,
    InvalidInput,
    InvalidPublicKeys,
    InvalidStoreShape,
    ResourceLimit,
}

impl AuditError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InputTooLarge => "input_too_large",
            Self::InvalidJson => "invalid_json",
            Self::InvalidInput => "invalid_audit_input",
            Self::InvalidPublicKeys => "invalid_public_keys",
            Self::InvalidStoreShape => "invalid_store_shape",
            Self::ResourceLimit => "audit_resource_limit",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AuditInput {
    public_keys: BTreeMap<String, String>,
    store: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyEnvelope {
    payload: LegacyPayload,
    proof: LegacyProof,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyProof {
    signer_id: String,
    signature_hex: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyPayload {
    event_id: String,
    namespace: String,
    occurred_at: String,
    idempotency_key: String,
    #[serde(default)]
    supersedes: Option<Vec<String>>,
    #[serde(default)]
    facts: Option<Vec<LegacyFact>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyFact {
    fact_id: String,
    subject: String,
    relation: String,
    object: String,
    #[serde(default)]
    attributes: Option<Map<String, Value>>,
}

#[derive(Debug, Default, Serialize)]
pub struct EnvelopeCounts {
    pub total: usize,
    pub well_formed: usize,
    pub malformed: usize,
    pub duplicate_event_ids: usize,
    pub duplicate_idempotency_keys: usize,
    pub unknown_signers: usize,
    pub signature_valid: usize,
    pub signature_invalid: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct IndexCounts {
    pub event_entries: usize,
    pub idempotency_entries: usize,
    pub event_matches: usize,
    pub event_mismatches: usize,
    pub event_missing: usize,
    pub idempotency_matches: usize,
    pub idempotency_mismatches: usize,
    pub idempotency_missing: usize,
    pub unreferenced_event_entries: usize,
    pub unreferenced_idempotency_entries: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct RustCompatibility {
    pub payload_parse_succeeded: usize,
    pub payload_parse_failed: usize,
    pub canonical_bytes_equal: usize,
    pub canonical_bytes_different: usize,
    pub canonical_encoding_failed: usize,
    pub timestamp_text_changed: usize,
    pub signature_valid: usize,
    pub signature_invalid: usize,
}

#[derive(Debug, Serialize)]
pub struct AuditScope {
    pub signatures_against_supplied_public_keys: bool,
    pub legacy_sha256_indexes_checked: bool,
    pub authority_or_namespace_admission_checked: bool,
    pub retained_policy_checked: bool,
    pub effects_recomputed_or_verified: bool,
    pub state_written_or_migrated: bool,
}

#[derive(Debug, Serialize)]
pub struct AuditResult {
    pub format: &'static str,
    pub envelopes: EnvelopeCounts,
    /// Only the array length is reported. This is not an effect-validity result.
    pub effects_not_verified: usize,
    pub legacy_indexes: IndexCounts,
    pub rust_reserialization: RustCompatibility,
    pub scope: AuditScope,
}

fn bounded_json(value: &Value, depth: usize, nodes: &mut usize) -> Result<(), AuditError> {
    *nodes += 1;
    if depth > MAX_JSON_DEPTH || *nodes > MAX_JSON_NODES {
        return Err(AuditError::ResourceLimit);
    }
    match value {
        Value::Array(values) => {
            for item in values { bounded_json(item, depth + 1, nodes)?; }
        }
        Value::Object(values) => {
            for item in values.values() { bounded_json(item, depth + 1, nodes)?; }
        }
        _ => {}
    }
    Ok(())
}

/// The standard definite-length CBOR head used by the exact legacy encoder.
fn cbor_length(major: u8, length: u64, out: &mut Vec<u8>) {
    if length < 24 {
        out.push((major << 5) | length as u8);
    } else if length <= u8::MAX as u64 {
        out.extend_from_slice(&[(major << 5) | 24, length as u8]);
    } else if length <= u16::MAX as u64 {
        out.push((major << 5) | 25);
        out.extend_from_slice(&(length as u16).to_be_bytes());
    } else if length <= u32::MAX as u64 {
        out.push((major << 5) | 26);
        out.extend_from_slice(&(length as u32).to_be_bytes());
    } else {
        out.push((major << 5) | 27);
        out.extend_from_slice(&length.to_be_bytes());
    }
}

fn cbor_text(value: &str, out: &mut Vec<u8>) {
    cbor_length(3, value.len() as u64, out);
    out.extend_from_slice(value.as_bytes());
}

fn cbor_json(value: &Value, out: &mut Vec<u8>) -> Result<(), AuditError> {
    match value {
        Value::Null => out.push(0xf6),
        Value::Bool(value) => out.push(if *value { 0xf5 } else { 0xf4 }),
        Value::String(value) => cbor_text(value, out),
        Value::Number(value) => {
            // JSON.parse in the original client produces JavaScript Number.
            // Safe integers use CBOR integer major types; every other finite
            // number uses the original float64 big-endian representation.
            let value = value.as_f64().filter(|v| v.is_finite()).ok_or(AuditError::InvalidInput)?;
            if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
                if value >= 0.0 { cbor_length(0, value as u64, out); }
                else { cbor_length(1, (-1.0 - value) as u64, out); }
            } else {
                out.push(0xfb);
                out.extend_from_slice(&value.to_be_bytes());
            }
        }
        Value::Array(values) => {
            cbor_length(4, values.len() as u64, out);
            for value in values { cbor_json(value, out)?; }
        }
        Value::Object(values) => cbor_object(values, out)?,
    }
    Ok(())
}

fn cbor_object(values: &Map<String, Value>, out: &mut Vec<u8>) -> Result<(), AuditError> {
    // JavaScript Object.keys(...).sort() compares UTF-16 code units. Do not
    // substitute Rust's UTF-8/BTree ordering for the legacy signed protocol.
    let mut keys = values.keys().collect::<Vec<_>>();
    keys.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    cbor_length(5, keys.len() as u64, out);
    for key in keys {
        cbor_text(key, out);
        cbor_json(&values[key], out)?;
    }
    Ok(())
}

fn legacy_payload_bytes(payload: &LegacyPayload) -> Result<Vec<u8>, AuditError> {
    let mut out = Vec::new();
    cbor_length(5, 6, &mut out);
    for (key, value) in [
        ("event_id", payload.event_id.as_str()),
        ("namespace", payload.namespace.as_str()),
        ("occurred_at", payload.occurred_at.as_str()),
        ("idempotency_key", payload.idempotency_key.as_str()),
    ] {
        cbor_text(key, &mut out);
        cbor_text(value, &mut out);
    }
    cbor_text("supersedes", &mut out);
    let supersedes = payload.supersedes.as_deref().unwrap_or(&[]);
    cbor_length(4, supersedes.len() as u64, &mut out);
    for value in supersedes { cbor_text(value, &mut out); }
    cbor_text("facts", &mut out);
    let facts = payload.facts.as_deref().unwrap_or(&[]);
    cbor_length(4, facts.len() as u64, &mut out);
    for fact in facts {
        cbor_length(5, 5, &mut out);
        for (key, value) in [
            ("fact_id", fact.fact_id.as_str()),
            ("subject", fact.subject.as_str()),
            ("relation", fact.relation.as_str()),
            ("object", fact.object.as_str()),
        ] {
            cbor_text(key, &mut out);
            cbor_text(value, &mut out);
        }
        cbor_text("attributes", &mut out);
        if let Some(attributes) = &fact.attributes { cbor_object(attributes, &mut out)?; }
        else { cbor_length(5, 0, &mut out); }
    }
    Ok(out)
}

fn legacy_index_hash(bytes: &[u8]) -> String {
    // This SHA-256 prefix is the retained CLIENT index convention. The original
    // Rust canonical_hash remains unchanged and is not substituted here.
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

pub fn audit_json(input: &[u8]) -> Result<AuditResult, AuditError> {
    if input.len() > MAX_INPUT_BYTES { return Err(AuditError::InputTooLarge); }
    let raw: Value = serde_json::from_slice(input).map_err(|_| AuditError::InvalidJson)?;
    let mut nodes = 0;
    bounded_json(&raw, 0, &mut nodes)?;
    let input: AuditInput = serde_json::from_value(raw).map_err(|_| AuditError::InvalidInput)?;
    if input.public_keys.is_empty() || input.public_keys.len() > 32
        || input.public_keys.iter().any(|(name, key)| name.is_empty() || name.len() > 128
            || key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err(AuditError::InvalidPublicKeys);
    }
    let store = input.store.as_object().ok_or(AuditError::InvalidStoreShape)?;
    if store.len() != 4 {
        return Err(AuditError::InvalidStoreShape);
    }
    let events = store.get("events").and_then(Value::as_array).ok_or(AuditError::InvalidStoreShape)?;
    let effects = store.get("effects").and_then(Value::as_array).ok_or(AuditError::InvalidStoreShape)?;
    let event_index = store.get("event_hashes").and_then(Value::as_object).ok_or(AuditError::InvalidStoreShape)?;
    let idempotency = store.get("idempotency").and_then(Value::as_object).ok_or(AuditError::InvalidStoreShape)?;
    if events.len() > MAX_EVENTS || effects.len() > MAX_EFFECTS
        || event_index.len() > MAX_INDEX_ENTRIES || idempotency.len() > MAX_INDEX_ENTRIES {
        return Err(AuditError::ResourceLimit);
    }
    let mut result = AuditResult {
        format: "retained-signed-events-audit-v1",
        envelopes: EnvelopeCounts { total: events.len(), ..Default::default() },
        effects_not_verified: effects.len(),
        legacy_indexes: IndexCounts {
            event_entries: event_index.len(), idempotency_entries: idempotency.len(), ..Default::default()
        },
        rust_reserialization: RustCompatibility::default(),
        scope: AuditScope {
            signatures_against_supplied_public_keys: true,
            legacy_sha256_indexes_checked: true,
            authority_or_namespace_admission_checked: false,
            retained_policy_checked: false,
            effects_recomputed_or_verified: false,
            state_written_or_migrated: false,
        },
    };
    let mut event_ids = BTreeSet::new();
    let mut idempotency_keys = BTreeSet::new();
    for value in events {
        let envelope: LegacyEnvelope = match serde_json::from_value(value.clone()) {
            Ok(envelope) => envelope,
            Err(_) => { result.envelopes.malformed += 1; continue; }
        };
        let bytes = legacy_payload_bytes(&envelope.payload)?;
        result.envelopes.well_formed += 1;
        if !event_ids.insert(envelope.payload.event_id.clone()) { result.envelopes.duplicate_event_ids += 1; }
        if !idempotency_keys.insert(envelope.payload.idempotency_key.clone()) { result.envelopes.duplicate_idempotency_keys += 1; }
        let hash = legacy_index_hash(&bytes);
        match event_index.get(&envelope.payload.event_id) {
            Some(value) if value.as_str() == Some(hash.as_str()) => result.legacy_indexes.event_matches += 1,
            Some(_) => result.legacy_indexes.event_mismatches += 1,
            None => result.legacy_indexes.event_missing += 1,
        }
        match idempotency.get(&envelope.payload.idempotency_key) {
            Some(value) if value.as_str() == Some(hash.as_str()) => result.legacy_indexes.idempotency_matches += 1,
            Some(_) => result.legacy_indexes.idempotency_mismatches += 1,
            None => result.legacy_indexes.idempotency_missing += 1,
        }
        let public_key = input.public_keys.get(&envelope.proof.signer_id);
        if let Some(public_key) = public_key {
            if Ed25519Signature::verify(&bytes, &envelope.proof.signature_hex, public_key).is_ok() {
                result.envelopes.signature_valid += 1;
            } else { result.envelopes.signature_invalid += 1; }
        } else { result.envelopes.unknown_signers += 1; }

        let native: EventPayload = match serde_json::from_value(value["payload"].clone()) {
            Ok(payload) => payload,
            Err(_) => { result.rust_reserialization.payload_parse_failed += 1; continue; }
        };
        result.rust_reserialization.payload_parse_succeeded += 1;
        if serde_json::to_value(&native).ok().and_then(|v| v.get("occurred_at").cloned())
            != Some(Value::String(envelope.payload.occurred_at.clone())) {
            result.rust_reserialization.timestamp_text_changed += 1;
        }
        match canonical_bytes(&native) {
            Ok(native_bytes) => {
                if native_bytes == bytes { result.rust_reserialization.canonical_bytes_equal += 1; }
                else { result.rust_reserialization.canonical_bytes_different += 1; }
                if let Some(public_key) = public_key {
                    if Ed25519Signature::verify(&native_bytes, &envelope.proof.signature_hex, public_key).is_ok() {
                        result.rust_reserialization.signature_valid += 1;
                    } else { result.rust_reserialization.signature_invalid += 1; }
                }
            }
            Err(_) => result.rust_reserialization.canonical_encoding_failed += 1,
        }
    }
    result.legacy_indexes.unreferenced_event_entries =
        event_index.keys().filter(|key| !event_ids.contains(*key)).count();
    result.legacy_indexes.unreferenced_idempotency_entries =
        idempotency.keys().filter(|key| !idempotency_keys.contains(*key)).count();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixtures() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/retained-event-audit.json")).unwrap()
    }

    fn audit(value: &Value) -> AuditResult { audit_json(&serde_json::to_vec(value).unwrap()).unwrap() }

    #[test]
    fn original_client_bytes_and_indexes_verify_without_changing_zero_millisecond_text() {
        let fixture = fixtures();
        let result = audit(&fixture["audit_input"]);
        assert_eq!(result.envelopes.signature_valid, 3);
        assert_eq!(result.envelopes.signature_invalid, 0);
        assert_eq!(result.legacy_indexes.event_matches, 3);
        assert_eq!(result.legacy_indexes.idempotency_matches, 3);
        assert_eq!(result.rust_reserialization.payload_parse_succeeded, 3);
        assert_eq!(result.rust_reserialization.timestamp_text_changed, 1);
        assert_eq!(result.rust_reserialization.canonical_bytes_equal, 2);
        assert_eq!(result.rust_reserialization.canonical_bytes_different, 1);
        assert_eq!(result.rust_reserialization.signature_valid, 2);
        assert_eq!(result.rust_reserialization.signature_invalid, 1);
        assert!(!result.scope.authority_or_namespace_admission_checked);
        assert!(!result.scope.state_written_or_migrated);
    }

    #[test]
    fn legacy_encoder_matches_independent_original_javascript_golden_bytes() {
        let fixture = fixtures();
        for (index, value) in fixture["audit_input"]["store"]["events"].as_array().unwrap().iter().enumerate() {
            let envelope: LegacyEnvelope = serde_json::from_value(value.clone()).unwrap();
            let bytes = legacy_payload_bytes(&envelope.payload).unwrap();
            assert_eq!(hex::encode(bytes), fixture["canonical_hex"][index].as_str().unwrap());
        }
        for entry in fixture["attribute_encoding_cases"].as_array().unwrap() {
            let mut bytes = Vec::new();
            cbor_json(&entry["value"], &mut bytes).unwrap();
            assert_eq!(hex::encode(bytes), entry["canonical_hex"].as_str().unwrap());
        }
    }

    #[test]
    fn signature_and_index_failures_are_independent_and_unknown_signers_are_not_admitted() {
        let mut value = fixtures()["audit_input"].clone();
        value["store"]["events"][0]["payload"]["namespace"] = json!("different-namespace");
        let result = audit(&value);
        assert_eq!(result.envelopes.signature_invalid, 1);
        assert_eq!(result.legacy_indexes.event_mismatches, 1);
        assert_eq!(result.legacy_indexes.idempotency_mismatches, 1);
        let mut value = fixtures()["audit_input"].clone();
        let id = value["store"]["events"][0]["payload"]["event_id"].as_str().unwrap().to_owned();
        value["store"]["event_hashes"][id] = json!("sha256:invented");
        let result = audit(&value);
        assert_eq!(result.envelopes.signature_valid, 3);
        assert_eq!(result.legacy_indexes.event_mismatches, 1);
        value["store"]["events"][0]["proof"]["signer_id"] = json!("unknown");
        let result = audit(&value);
        assert_eq!(result.envelopes.unknown_signers, 1);
        assert_eq!(result.envelopes.signature_valid, 2);
    }

    #[test]
    fn duplicate_missing_and_extra_indexes_are_counted_without_emitting_identifiers() {
        let mut value = fixtures()["audit_input"].clone();
        let first = value["store"]["events"][0].clone();
        let event_id = first["payload"]["event_id"].as_str().unwrap().to_owned();
        value["store"]["events"].as_array_mut().unwrap().push(first);
        value["store"]["event_hashes"].as_object_mut().unwrap().remove(&event_id);
        value["store"]["idempotency"]["unexpected-index"] = json!("sha256:extra");
        let result = audit(&value);
        assert_eq!(result.envelopes.duplicate_event_ids, 1);
        assert_eq!(result.envelopes.duplicate_idempotency_keys, 1);
        assert_eq!(result.legacy_indexes.event_missing, 2);
        assert_eq!(result.legacy_indexes.unreferenced_idempotency_entries, 1);
        let output = serde_json::to_string(&result).unwrap();
        assert!(!output.contains(&event_id));
        assert!(!output.contains("fixture-account"));
        assert!(!output.contains("unexpected-index"));
    }

    #[test]
    fn malformed_store_and_oversize_input_fail_with_fixed_non_sensitive_codes() {
        assert_eq!(audit_json(&vec![b' '; MAX_INPUT_BYTES + 1]).unwrap_err(), AuditError::InputTooLarge);
        assert_eq!(audit_json(b"{private_customer_body").unwrap_err(), AuditError::InvalidJson);
        let mut value = fixtures()["audit_input"].clone();
        value["store"].as_object_mut().unwrap().remove("effects");
        assert_eq!(audit_json(&serde_json::to_vec(&value).unwrap()).unwrap_err(), AuditError::InvalidStoreShape);
        let mut value = fixtures()["audit_input"].clone();
        value["public_keys"] = json!({});
        assert_eq!(audit_json(&serde_json::to_vec(&value).unwrap()).unwrap_err(), AuditError::InvalidPublicKeys);
    }

    #[test]
    fn empty_store_is_read_only_and_has_no_implicit_key_or_policy() {
        let value = json!({ "public_keys": fixtures()["audit_input"]["public_keys"], "store": {
            "events": [], "effects": [], "event_hashes": {}, "idempotency": {}
        } });
        let result = audit(&value);
        assert_eq!(result.envelopes.total, 0);
        assert_eq!(result.effects_not_verified, 0);
        assert!(!result.scope.retained_policy_checked);
        assert!(!result.scope.effects_recomputed_or_verified);
    }
}

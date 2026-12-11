use crate::config::CheckLicenseOnlineConfig;
use crate::error::CheckLicenseOnlineError;
use entitlement::{Canonical, Signing};
use object_store::ObjectStore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use signed_event_effects::{
    project_capability_effect_lifecycle_graph_with_facts, CapabilityEffectLifecycleGraph,
    CapabilityEffectLifecycleProjectionSet, EventFact, LifecycleErrorFact, RuleGraph,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedEventEffectLifecycleBundle {
    pub schema: String,
    pub bundle_id: String,
    pub signed_at: String,
    pub rule_graph: RuleGraph,
    pub lifecycle_graph: CapabilityEffectLifecycleGraph,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedEventEffectLifecycleFactSet {
    pub schema: String,
    pub fact_set_id: String,
    pub signed_at: String,
    pub facts: Vec<EventFact>,
}

#[derive(Debug, Clone)]
pub struct LoadedSignedEventEffectState {
    pub bundle: SignedEventEffectLifecycleBundle,
    pub fact_set: SignedEventEffectLifecycleFactSet,
    pub lifecycle_projection_set: CapabilityEffectLifecycleProjectionSet,
}

#[derive(Debug, Clone)]
pub struct SignedEventEffectStateObjectKeys {
    pub lifecycle_bundle: String,
    pub lifecycle_bundle_signature: String,
    pub lifecycle_fact_set: String,
    pub lifecycle_fact_set_signature: String,
}

impl LoadedSignedEventEffectState {
    pub fn rule_graph(&self) -> &RuleGraph {
        &self.bundle.rule_graph
    }

    pub fn lifecycle_projection_set(&self) -> &CapabilityEffectLifecycleProjectionSet {
        &self.lifecycle_projection_set
    }
}

pub fn load_signed_event_effect_state_from_signed_bytes(
    lifecycle_bundle_json: &[u8],
    lifecycle_bundle_sig_hex: &str,
    lifecycle_fact_set_json: &[u8],
    lifecycle_fact_set_sig_hex: &str,
    publisher_key_hex: &str,
) -> Result<LoadedSignedEventEffectState, CheckLicenseOnlineError> {
    verify_signed_json(
        lifecycle_bundle_json,
        lifecycle_bundle_sig_hex,
        publisher_key_hex,
        "signed event effect lifecycle bundle",
    )?;
    verify_signed_json(
        lifecycle_fact_set_json,
        lifecycle_fact_set_sig_hex,
        publisher_key_hex,
        "signed event effect lifecycle fact set",
    )?;
    reject_retired_embedded_lifecycle_facts(lifecycle_bundle_json)?;
    let bundle: SignedEventEffectLifecycleBundle = serde_json::from_slice(lifecycle_bundle_json)
        .map_err(|error| {
            CheckLicenseOnlineError::internal_error(format!(
                "signed event effect lifecycle bundle JSON parse failed: {error}"
            ))
        })?;
    let fact_set: SignedEventEffectLifecycleFactSet =
        serde_json::from_slice(lifecycle_fact_set_json).map_err(|error| {
            CheckLicenseOnlineError::internal_error(format!(
                "signed event effect lifecycle fact set JSON parse failed: {error}"
            ))
        })?;
    require_non_empty(&bundle.schema, "lifecycle bundle schema")?;
    require_non_empty(&bundle.bundle_id, "lifecycle bundle bundle_id")?;
    require_non_empty(&bundle.signed_at, "lifecycle bundle signed_at")?;
    require_non_empty(&fact_set.schema, "lifecycle fact set schema")?;
    require_non_empty(&fact_set.fact_set_id, "lifecycle fact set fact_set_id")?;
    require_non_empty(&fact_set.signed_at, "lifecycle fact set signed_at")?;
    let lifecycle_projection_set = project_capability_effect_lifecycle_graph_with_facts(
        &bundle.lifecycle_graph,
        &fact_set.facts,
    )
    .map_err(|error| {
        CheckLicenseOnlineError::policy_data_invalid(format!(
            "signed event effect lifecycle graph projection failed: {error}"
        ))
    })?;
    require_lifecycle_projection_set_satisfied(&lifecycle_projection_set)?;
    Ok(LoadedSignedEventEffectState {
        bundle,
        fact_set,
        lifecycle_projection_set,
    })
}

pub async fn fetch_and_verify_signed_event_effect_state_from_object_store(
    object_store: &dyn ObjectStore,
    config: &CheckLicenseOnlineConfig,
) -> Result<LoadedSignedEventEffectState, CheckLicenseOnlineError> {
    let keys = signed_event_effect_state_object_keys(config);
    fetch_and_verify_signed_event_effect_state(object_store, &keys, &config.publisher_key_hex).await
}

pub async fn fetch_and_verify_signed_event_effect_state(
    object_store: &dyn ObjectStore,
    keys: &SignedEventEffectStateObjectKeys,
    publisher_key_hex: &str,
) -> Result<LoadedSignedEventEffectState, CheckLicenseOnlineError> {
    let lifecycle_bundle_json = fetch_object(object_store, &keys.lifecycle_bundle).await?;
    let lifecycle_bundle_sig = fetch_text(object_store, &keys.lifecycle_bundle_signature).await?;
    let lifecycle_fact_set_json = fetch_object(object_store, &keys.lifecycle_fact_set).await?;
    let lifecycle_fact_set_sig =
        fetch_text(object_store, &keys.lifecycle_fact_set_signature).await?;
    load_signed_event_effect_state_from_signed_bytes(
        &lifecycle_bundle_json,
        lifecycle_bundle_sig.trim(),
        &lifecycle_fact_set_json,
        lifecycle_fact_set_sig.trim(),
        publisher_key_hex,
    )
}

pub fn signed_event_effect_state_object_keys(
    config: &CheckLicenseOnlineConfig,
) -> SignedEventEffectStateObjectKeys {
    SignedEventEffectStateObjectKeys {
        lifecycle_bundle: config
            .signed_event_effect_lifecycle_bundle_object_key
            .clone(),
        lifecycle_bundle_signature: config
            .signed_event_effect_lifecycle_bundle_signature_object_key
            .clone(),
        lifecycle_fact_set: config
            .signed_event_effect_lifecycle_fact_set_object_key
            .clone(),
        lifecycle_fact_set_signature: config
            .signed_event_effect_lifecycle_fact_set_signature_object_key
            .clone(),
    }
}

fn verify_signed_json(
    json_bytes: &[u8],
    sig_hex: &str,
    publisher_key_hex: &str,
    label: &str,
) -> Result<(), CheckLicenseOnlineError> {
    let canonical = Canonical::canonicalize(json_bytes).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!("{label} canonicalization failed: {error}"))
    })?;
    Signing::verify(&canonical, sig_hex, publisher_key_hex).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!(
            "{label} signature verification failed: {error}"
        ))
    })
}

async fn fetch_object(
    object_store: &dyn ObjectStore,
    key: &str,
) -> Result<Vec<u8>, CheckLicenseOnlineError> {
    object_store
        .read_object(key)
        .await
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))
}

async fn fetch_text(
    object_store: &dyn ObjectStore,
    key: &str,
) -> Result<String, CheckLicenseOnlineError> {
    let bytes = fetch_object(object_store, key).await?;
    String::from_utf8(bytes)
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))
}

fn reject_retired_embedded_lifecycle_facts(
    lifecycle_bundle_json: &[u8],
) -> Result<(), CheckLicenseOnlineError> {
    let value: Value = serde_json::from_slice(lifecycle_bundle_json).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!(
            "signed event effect lifecycle bundle JSON parse failed: {error}"
        ))
    })?;
    if value
        .as_object()
        .is_some_and(|object| object.contains_key("lifecycle_facts"))
    {
        return Err(CheckLicenseOnlineError::policy_data_invalid(
            "signed event effect lifecycle bundle uses retired embedded lifecycle_facts; publish a separate signed lifecycle fact set"
                .to_string(),
        ));
    }
    Ok(())
}

fn require_non_empty(value: &str, field: &'static str) -> Result<(), CheckLicenseOnlineError> {
    if value.trim().is_empty() {
        Err(CheckLicenseOnlineError::internal_error(format!(
            "{field} must not be empty"
        )))
    } else {
        Ok(())
    }
}

fn require_lifecycle_projection_set_satisfied(
    projection_set: &CapabilityEffectLifecycleProjectionSet,
) -> Result<(), CheckLicenseOnlineError> {
    if projection_set.errors.is_empty()
        && projection_set
            .projections
            .iter()
            .all(|projection| projection.satisfied && projection.errors.is_empty())
    {
        return Ok(());
    }
    Err(CheckLicenseOnlineError::policy_data_invalid(format!(
        "signed event effect lifecycle graph has unsatisfied facts: {}",
        lifecycle_errors_message(&projection_set.errors)
    )))
}

fn lifecycle_errors_message(errors: &[LifecycleErrorFact]) -> String {
    if errors.is_empty() {
        return "projection status is unsatisfied without error facts".to_string();
    }
    errors
        .iter()
        .map(|error| {
            format!(
                "code={} subject={} relation={} object={} proof={}",
                error.code, error.subject, error.relation, error.object, error.proof.canonical_hash
            )
        })
        .collect::<Vec<_>>()
        .join("; ")
}

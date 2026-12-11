// /Users/brianakhtar/dev/architect/crates/check-license-online/src/publish_signed_event_effect_state.rs
//
// Purpose:
// Sign and publish signed-event/effect lifecycle bundles through the same generic
// object-store contract that the check-license-online service reads.
//
// Invariants:
// - The publisher is content-agnostic: rule meanings are data, not Rust match arms.
// - Signing uses the same canonical JSON primitive that verification uses.
// - Object keys are caller-provided configuration data.

use bitfield_crypto::Multihash;
use entitlement::{Canonical, Signing};
use object_store::{ObjectStore, ObjectToWrite};
use serde::{Deserialize, Serialize};

use crate::error::CheckLicenseOnlineError;
use crate::signed_event_effect_state::{
    load_signed_event_effect_state_from_signed_bytes, SignedEventEffectLifecycleBundle,
    SignedEventEffectLifecycleFactSet, SignedEventEffectStateObjectKeys,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedEventEffectPublishReport {
    pub lifecycle_bundle_object_key: String,
    pub lifecycle_bundle_signature_object_key: String,
    pub lifecycle_fact_set_object_key: String,
    pub lifecycle_fact_set_signature_object_key: String,
    pub bundle_id: String,
    pub fact_set_id: String,
    pub schema: String,
    pub fact_set_schema: String,
    pub signed_at: String,
    pub fact_set_signed_at: String,
    pub lifecycle_bundle_hash: String,
    pub lifecycle_bundle_signature_hash: String,
    pub lifecycle_fact_set_hash: String,
    pub lifecycle_fact_set_signature_hash: String,
}

#[derive(Debug, Clone)]
pub struct SignedEventEffectSignedBytes {
    pub lifecycle_bundle_json: Vec<u8>,
    pub lifecycle_bundle_signature_hex: String,
    pub lifecycle_fact_set_json: Vec<u8>,
    pub lifecycle_fact_set_signature_hex: String,
    pub report: SignedEventEffectPublishReport,
}

pub fn sign_signed_event_effect_state(
    bundle: &SignedEventEffectLifecycleBundle,
    fact_set: &SignedEventEffectLifecycleFactSet,
    keys: &SignedEventEffectStateObjectKeys,
    publisher_private_key_hex: &str,
    publisher_public_key_hex: &str,
) -> Result<SignedEventEffectSignedBytes, CheckLicenseOnlineError> {
    let lifecycle_bundle_json = serde_json::to_vec_pretty(bundle).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!(
            "signed event effect lifecycle bundle JSON serialization failed: {error}"
        ))
    })?;
    let lifecycle_fact_set_json = serde_json::to_vec_pretty(fact_set).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!(
            "signed event effect lifecycle fact set JSON serialization failed: {error}"
        ))
    })?;
    let lifecycle_bundle_canonical =
        Canonical::canonicalize(&lifecycle_bundle_json).map_err(|error| {
            CheckLicenseOnlineError::internal_error(format!(
                "signed event effect lifecycle bundle canonicalization failed: {error}"
            ))
        })?;
    let lifecycle_fact_set_canonical =
        Canonical::canonicalize(&lifecycle_fact_set_json).map_err(|error| {
            CheckLicenseOnlineError::internal_error(format!(
                "signed event effect lifecycle fact set canonicalization failed: {error}"
            ))
        })?;
    let lifecycle_bundle_signature_hex =
        Signing::sign(&lifecycle_bundle_canonical, publisher_private_key_hex).map_err(|error| {
            CheckLicenseOnlineError::internal_error(format!(
                "signed event effect lifecycle bundle signing failed: {error}"
            ))
        })?;
    let lifecycle_fact_set_signature_hex =
        Signing::sign(&lifecycle_fact_set_canonical, publisher_private_key_hex).map_err(
            |error| {
                CheckLicenseOnlineError::internal_error(format!(
                    "signed event effect lifecycle fact set signing failed: {error}"
                ))
            },
        )?;
    load_signed_event_effect_state_from_signed_bytes(
        &lifecycle_bundle_json,
        &lifecycle_bundle_signature_hex,
        &lifecycle_fact_set_json,
        &lifecycle_fact_set_signature_hex,
        publisher_public_key_hex,
    )?;
    let report = SignedEventEffectPublishReport {
        lifecycle_bundle_object_key: keys.lifecycle_bundle.clone(),
        lifecycle_bundle_signature_object_key: keys.lifecycle_bundle_signature.clone(),
        lifecycle_fact_set_object_key: keys.lifecycle_fact_set.clone(),
        lifecycle_fact_set_signature_object_key: keys.lifecycle_fact_set_signature.clone(),
        bundle_id: bundle.bundle_id.clone(),
        fact_set_id: fact_set.fact_set_id.clone(),
        schema: bundle.schema.clone(),
        fact_set_schema: fact_set.schema.clone(),
        signed_at: bundle.signed_at.clone(),
        fact_set_signed_at: fact_set.signed_at.clone(),
        lifecycle_bundle_hash: content_hash(&lifecycle_bundle_json),
        lifecycle_bundle_signature_hash: content_hash(lifecycle_bundle_signature_hex.as_bytes()),
        lifecycle_fact_set_hash: content_hash(&lifecycle_fact_set_json),
        lifecycle_fact_set_signature_hash: content_hash(
            lifecycle_fact_set_signature_hex.as_bytes(),
        ),
    };
    Ok(SignedEventEffectSignedBytes {
        lifecycle_bundle_json,
        lifecycle_bundle_signature_hex,
        lifecycle_fact_set_json,
        lifecycle_fact_set_signature_hex,
        report,
    })
}

pub async fn publish_signed_event_effect_state(
    object_store: &dyn ObjectStore,
    bundle: &SignedEventEffectLifecycleBundle,
    fact_set: &SignedEventEffectLifecycleFactSet,
    keys: &SignedEventEffectStateObjectKeys,
    publisher_private_key_hex: &str,
    publisher_public_key_hex: &str,
) -> Result<SignedEventEffectPublishReport, CheckLicenseOnlineError> {
    let signed = sign_signed_event_effect_state(
        bundle,
        fact_set,
        keys,
        publisher_private_key_hex,
        publisher_public_key_hex,
    )?;
    object_store
        .write_object(
            ObjectToWrite {
                object_key: keys.lifecycle_bundle.clone(),
                content_type: "application/json".to_string(),
            },
            signed.lifecycle_bundle_json,
        )
        .await
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    object_store
        .write_object(
            ObjectToWrite {
                object_key: keys.lifecycle_bundle_signature.clone(),
                content_type: "text/plain; charset=utf-8".to_string(),
            },
            signed.lifecycle_bundle_signature_hex.into_bytes(),
        )
        .await
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    object_store
        .write_object(
            ObjectToWrite {
                object_key: keys.lifecycle_fact_set.clone(),
                content_type: "application/json".to_string(),
            },
            signed.lifecycle_fact_set_json,
        )
        .await
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    object_store
        .write_object(
            ObjectToWrite {
                object_key: keys.lifecycle_fact_set_signature.clone(),
                content_type: "text/plain; charset=utf-8".to_string(),
            },
            signed.lifecycle_fact_set_signature_hex.into_bytes(),
        )
        .await
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    Ok(signed.report)
}

fn content_hash(bytes: &[u8]) -> String {
    Multihash::hash(bytes).to_code_hex()
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};
    use std::sync::{Arc, Mutex};

    use object_store::{ObjectStoreError, ObjectStoreFuture, ShortLivedReadUrl};
    use serde_json::json;
    use signed_event_effects::{
        CapabilityEffectLifecycleGraph, CapabilityEffectLifecycleNode,
        CapabilityEffectLifecycleProjectionDescriptor, EffectRule, EffectTemplate, EventFact,
        FactField, FactSelector, Predicate, RuleGraph, SignerAuthority, ValueRef, ValueSource,
    };

    use super::*;
    use crate::error::CheckLicenseOnlineErrorCode;
    use crate::signed_event_effect_state::fetch_and_verify_signed_event_effect_state;

    #[tokio::test]
    async fn publish_writes_bytes_that_the_service_loader_verifies() {
        let publisher_private_key_hex =
            "1111111111111111111111111111111111111111111111111111111111111111";
        let publisher_public_key_hex =
            Signing::public_key_from_private(publisher_private_key_hex).unwrap();
        let keys = SignedEventEffectStateObjectKeys {
            lifecycle_bundle: "lifecycle.json".to_string(),
            lifecycle_bundle_signature: "lifecycle.sig".to_string(),
            lifecycle_fact_set: "facts.json".to_string(),
            lifecycle_fact_set_signature: "facts.sig".to_string(),
        };
        let object_store = MemoryObjectStore::default();
        let bundle = test_bundle();
        let fact_set = test_fact_set(Vec::new());

        let report = publish_signed_event_effect_state(
            &object_store,
            &bundle,
            &fact_set,
            &keys,
            publisher_private_key_hex,
            &publisher_public_key_hex,
        )
        .await
        .unwrap();

        assert_eq!(report.bundle_id, "test-bundle");
        assert_eq!(report.fact_set_id, "test-fact-set");
        assert_eq!(report.lifecycle_bundle_object_key, "lifecycle.json");
        assert_eq!(report.lifecycle_fact_set_object_key, "facts.json");
        let loaded = fetch_and_verify_signed_event_effect_state(
            &object_store,
            &keys,
            &publisher_public_key_hex,
        )
        .await
        .unwrap();
        assert_eq!(loaded.bundle.bundle_id, "test-bundle");
        assert_eq!(loaded.fact_set.fact_set_id, "test-fact-set");
        assert_eq!(loaded.bundle.rule_graph.emit.len(), 1);
        assert!(loaded.lifecycle_projection_set.errors.is_empty());
    }

    #[test]
    fn loader_rejects_signed_lifecycle_bundle_with_unsatisfied_graph_facts() {
        let publisher_private_key_hex =
            "1111111111111111111111111111111111111111111111111111111111111111";
        let publisher_public_key_hex =
            Signing::public_key_from_private(publisher_private_key_hex).unwrap();
        let mut bundle = test_bundle();
        bundle.lifecycle_graph.nodes[0]
            .content_ref_ids
            .push("missing-content-ref".to_string());
        let fact_set = test_fact_set(Vec::new());
        let (lifecycle_bundle_json, lifecycle_bundle_signature_hex) =
            signed_json(&bundle, publisher_private_key_hex);
        let (lifecycle_fact_set_json, lifecycle_fact_set_signature_hex) =
            signed_json(&fact_set, publisher_private_key_hex);

        let error = load_signed_event_effect_state_from_signed_bytes(
            &lifecycle_bundle_json,
            &lifecycle_bundle_signature_hex,
            &lifecycle_fact_set_json,
            &lifecycle_fact_set_signature_hex,
            &publisher_public_key_hex,
        )
        .unwrap_err();

        assert_eq!(error.code, CheckLicenseOnlineErrorCode::PolicyDataInvalid);
        assert!(error
            .message
            .contains("code=SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_MISSING"));
        assert!(error.message.contains("subject=node-a"));
        assert!(error.message.contains("object=missing-content-ref"));
    }

    #[test]
    fn loader_rejects_fact_projected_lifecycle_without_matching_facts() {
        let publisher_private_key_hex =
            "1111111111111111111111111111111111111111111111111111111111111111";
        let publisher_public_key_hex =
            Signing::public_key_from_private(publisher_private_key_hex).unwrap();
        let mut bundle = test_bundle();
        bundle.lifecycle_graph.projection_descriptors[0].selectors = vec![FactSelector {
            alias: "ready".to_string(),
            subject: Some("node-a".to_string()),
            relation: Some("is-ready".to_string()),
            object: Some("node-a".to_string()),
            attributes: BTreeMap::new(),
        }];
        bundle.lifecycle_graph.projection_descriptors[0].predicates =
            vec![Predicate::ValueEquals {
                left: ValueRef {
                    alias: "ready".to_string(),
                    field: FactField::Attribute {
                        key: "state".to_string(),
                    },
                },
                value: json!("ready"),
            }];
        let fact_set = test_fact_set(Vec::new());
        let (lifecycle_bundle_json, lifecycle_bundle_signature_hex) =
            signed_json(&bundle, publisher_private_key_hex);
        let (lifecycle_fact_set_json, lifecycle_fact_set_signature_hex) =
            signed_json(&fact_set, publisher_private_key_hex);

        let error = load_signed_event_effect_state_from_signed_bytes(
            &lifecycle_bundle_json,
            &lifecycle_bundle_signature_hex,
            &lifecycle_fact_set_json,
            &lifecycle_fact_set_signature_hex,
            &publisher_public_key_hex,
        )
        .unwrap_err();

        assert_eq!(error.code, CheckLicenseOnlineErrorCode::PolicyDataInvalid);
        assert!(error
            .message
            .contains("SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_FACTS_UNSATISFIED"));
        assert!(error.message.contains("subject=projection-a"));
    }

    #[test]
    fn loader_accepts_fact_projected_lifecycle_with_matching_facts() {
        let publisher_private_key_hex =
            "1111111111111111111111111111111111111111111111111111111111111111";
        let publisher_public_key_hex =
            Signing::public_key_from_private(publisher_private_key_hex).unwrap();
        let mut bundle = test_bundle();
        bundle.lifecycle_graph.projection_descriptors[0].selectors = vec![FactSelector {
            alias: "ready".to_string(),
            subject: Some("node-a".to_string()),
            relation: Some("is-ready".to_string()),
            object: Some("node-a".to_string()),
            attributes: BTreeMap::new(),
        }];
        bundle.lifecycle_graph.projection_descriptors[0].predicates =
            vec![Predicate::ValueEquals {
                left: ValueRef {
                    alias: "ready".to_string(),
                    field: FactField::Attribute {
                        key: "state".to_string(),
                    },
                },
                value: json!("ready"),
            }];
        let fact_set = test_fact_set(vec![EventFact {
            fact_id: "fact-ready".to_string(),
            subject: "node-a".to_string(),
            relation: "is-ready".to_string(),
            object: "node-a".to_string(),
            attributes: BTreeMap::from([("state".to_string(), json!("ready"))]),
        }]);
        let (lifecycle_bundle_json, lifecycle_bundle_signature_hex) =
            signed_json(&bundle, publisher_private_key_hex);
        let (lifecycle_fact_set_json, lifecycle_fact_set_signature_hex) =
            signed_json(&fact_set, publisher_private_key_hex);

        let loaded = load_signed_event_effect_state_from_signed_bytes(
            &lifecycle_bundle_json,
            &lifecycle_bundle_signature_hex,
            &lifecycle_fact_set_json,
            &lifecycle_fact_set_signature_hex,
            &publisher_public_key_hex,
        )
        .unwrap();

        assert!(loaded.lifecycle_projection_set.errors.is_empty());
        assert!(loaded.lifecycle_projection_set.projections[0].satisfied);
    }

    #[test]
    fn loader_rejects_retired_embedded_lifecycle_facts() {
        let publisher_private_key_hex =
            "1111111111111111111111111111111111111111111111111111111111111111";
        let publisher_public_key_hex =
            Signing::public_key_from_private(publisher_private_key_hex).unwrap();
        let mut bundle_value = serde_json::to_value(test_bundle()).unwrap();
        bundle_value["lifecycle_facts"] = json!([]);
        let fact_set = test_fact_set(Vec::new());
        let (lifecycle_bundle_json, lifecycle_bundle_signature_hex) =
            signed_json(&bundle_value, publisher_private_key_hex);
        let (lifecycle_fact_set_json, lifecycle_fact_set_signature_hex) =
            signed_json(&fact_set, publisher_private_key_hex);

        let error = load_signed_event_effect_state_from_signed_bytes(
            &lifecycle_bundle_json,
            &lifecycle_bundle_signature_hex,
            &lifecycle_fact_set_json,
            &lifecycle_fact_set_signature_hex,
            &publisher_public_key_hex,
        )
        .unwrap_err();

        assert_eq!(error.code, CheckLicenseOnlineErrorCode::PolicyDataInvalid);
        assert!(error.message.contains("retired embedded lifecycle_facts"));
    }

    fn test_bundle() -> SignedEventEffectLifecycleBundle {
        SignedEventEffectLifecycleBundle {
            schema: "signed-event-effects.lifecycle".to_string(),
            bundle_id: "test-bundle".to_string(),
            signed_at: "2026-05-15T00:00:00Z".to_string(),
            rule_graph: RuleGraph {
                authorities: vec![SignerAuthority {
                    signer_id: "operator".to_string(),
                    public_key_hex: "0".repeat(64),
                    namespaces: vec!["commerce".to_string()],
                }],
                reject: vec![],
                emit: vec![EffectRule {
                    rule_id: "emit-account-access".to_string(),
                    selectors: vec![FactSelector {
                        alias: "event".to_string(),
                        subject: None,
                        relation: Some("account.lifecycle".to_string()),
                        object: None,
                        attributes: BTreeMap::from([(
                            "event_type".to_string(),
                            json!("account_created"),
                        )]),
                    }],
                    predicates: vec![],
                    effects: vec![EffectTemplate { material_merge: Vec::new(),
                        effect_id: vec![
                            ValueSource::Literal {
                                value: json!("license_access"),
                            },
                            ValueSource::Field {
                                value_ref: ValueRef {
                                    alias: "event".to_string(),
                                    field: FactField::Subject,
                                },
                            },
                        ],
                        kind: "license_access".to_string(),
                        subject: Some(ValueSource::Field {
                            value_ref: ValueRef {
                                alias: "event".to_string(),
                                field: FactField::Subject,
                            },
                        }),
                        object: None,
                        material: BTreeMap::from([(
                            "access_granted".to_string(),
                            ValueSource::Literal { value: json!(true) },
                        )]),
                    }],
                }],
            },
            lifecycle_graph: CapabilityEffectLifecycleGraph {
                graph_id: "graph-a".to_string(),
                content_refs: Vec::new(),
                nodes: vec![CapabilityEffectLifecycleNode {
                    node_id: "node-a".to_string(),
                    kind: "ready".to_string(),
                    content_ref_ids: Vec::new(),
                    attributes: BTreeMap::new(),
                }],
                dependencies: Vec::new(),
                proof_descriptors: Vec::new(),
                projection_descriptors: vec![CapabilityEffectLifecycleProjectionDescriptor {
                    projection_id: "projection-a".to_string(),
                    kind: "admission".to_string(),
                    node_ids: vec!["node-a".to_string()],
                    selectors: Vec::new(),
                    predicates: Vec::new(),
                    effects: Vec::new(),
                    attributes: BTreeMap::new(),
                }],
                attributes: BTreeMap::new(),
            },
        }
    }

    fn test_fact_set(facts: Vec<EventFact>) -> SignedEventEffectLifecycleFactSet {
        SignedEventEffectLifecycleFactSet {
            schema: "signed-event-effects.lifecycle-facts".to_string(),
            fact_set_id: "test-fact-set".to_string(),
            signed_at: "2026-05-15T00:00:00Z".to_string(),
            facts,
        }
    }

    fn signed_json<T: serde::Serialize>(
        value: &T,
        publisher_private_key_hex: &str,
    ) -> (Vec<u8>, String) {
        let json = serde_json::to_vec_pretty(value).unwrap();
        let canonical = Canonical::canonicalize(&json).unwrap();
        let signature_hex = Signing::sign(&canonical, publisher_private_key_hex).unwrap();
        (json, signature_hex)
    }

    #[derive(Default)]
    struct MemoryObjectStore {
        objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    }

    impl ObjectStore for MemoryObjectStore {
        fn read_object<'a>(&'a self, object_key: &'a str) -> ObjectStoreFuture<'a, Vec<u8>> {
            Box::pin(async move {
                self.objects
                    .lock()
                    .unwrap()
                    .get(object_key)
                    .cloned()
                    .ok_or_else(|| ObjectStoreError::NotFound {
                        object_key: object_key.to_string(),
                    })
            })
        }

        fn write_object<'a>(
            &'a self,
            object: ObjectToWrite,
            bytes: Vec<u8>,
        ) -> ObjectStoreFuture<'a, ()> {
            Box::pin(async move {
                self.objects
                    .lock()
                    .unwrap()
                    .insert(object.object_key, bytes);
                Ok(())
            })
        }

        fn build_read_url(
            &self,
            object_key: &str,
            _ttl_secs: u64,
        ) -> Result<ShortLivedReadUrl, ObjectStoreError> {
            Err(ObjectStoreError::Request(format!(
                "memory object store has no read URL for {object_key}"
            )))
        }
    }
}

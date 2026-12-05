// /Users/brianakhtar/dev/architect/crates/check-license-online/tests/issuer_v2_object_store_roundtrip_test.rs
//
// PURPOSE: Prove the v2 per-device `runtime_permission` trial-lease signed-event/effect
// bundle (crate::issuer_v2_trial_bundle -- the SSOT proven end-to-end by
// tests/trial_grant_reference_test.rs and tests/boot_gate_roundtrip_test.rs) survives a
// REAL object-store publish -> fetch round-trip, through the EXACT same generic
// `ObjectStore` contract the live S3 issuer deployment uses
// (publish_signed_event_effect_state::publish_signed_event_effect_state writing, and
// signed_event_effect_state::fetch_and_verify_signed_event_effect_state reading).
//
// WHY THIS IS DISTINCT FROM trial_grant_reference_test.rs / boot_gate_roundtrip_test.rs:
// Those tests construct a `LoadedSignedEventEffectState` DIRECTLY in-process (see
// trial_grant_reference_test.rs::test_state, which builds
// `LoadedSignedEventEffectState { bundle, fact_set, lifecycle_projection_set }` by hand
// and never touches an `ObjectStore` at all -- its `NoopObjectStore` always fails reads).
// `publish_signed_event_effect_state::tests::publish_writes_bytes_that_the_service_loader_verifies`
// DOES exercise a real publish -> fetch round trip, but only against a synthetic
// `MemoryObjectStore` test double and a synthetic rule/lifecycle graph, not the v2 SSOT
// bundle the operator actually emits and the production issuer route actually loads.
//
// This test closes that gap: it publishes the SAME `issuer_v2_trial_lifecycle_bundle` +
// `issuer_v2_trial_reference_fact_set` the operator-facing `emit_issuer_v2_trial_bundle`
// binary emits, through a REAL `object_store::FilesystemObjectStore` (the same
// `ObjectStore` trait object the S3-backed `sigv4_object_store_method` implements --
// `signed_event_effect_state::fetch_and_verify_signed_event_effect_state` takes
// `&dyn ObjectStore` and has no idea whether bytes came from a filesystem or from S3),
// and then fetches + verifies it back byte-for-byte through the identical loader function
// the check-license-online service calls on every config refresh
// (`fetch_and_verify_signed_event_effect_state_from_object_store` wraps this exact
// function). No S3 credentials, no network -- a local filesystem store round-trips
// through the SAME serialize -> canonicalize -> sign -> write_object -> read_object ->
// verify -> deserialize -> project chain that production traffic goes through.

use check_license_online::issuer_v2_trial_bundle::{
    issuer_v2_trial_lifecycle_bundle, issuer_v2_trial_reference_fact_set,
};
use check_license_online::publish_signed_event_effect_state::publish_signed_event_effect_state;
use check_license_online::signed_event_effect_state::{
    fetch_and_verify_signed_event_effect_state, SignedEventEffectStateObjectKeys,
};
use entitlement::Signing;
use object_store::{filesystem_object_store_method, ObjectStoreConfig, ObjectStoreRegistry};

#[tokio::test]
async fn issuer_v2_trial_bundle_survives_real_object_store_publish_fetch_roundtrip() {
    // Same reference operator key trial_grant_reference_test.rs / boot_gate_roundtrip_test.rs
    // use, so this bundle is internally consistent with the rest of the proven v2 chain.
    let seed = hex::encode([7u8; 32]);
    let pubkey = Signing::public_key_from_private(&seed).unwrap();

    let bundle = issuer_v2_trial_lifecycle_bundle(
        "bitfield-runtime-trial-lease-v2",
        &pubkey,
        &["test".to_string()],
        &["com.test.app".to_string()],
        3600,
        "test-issuer",
    );
    let fact_set = issuer_v2_trial_reference_fact_set("bitfield-runtime-trial-lease-v2-facts");

    let keys = SignedEventEffectStateObjectKeys {
        lifecycle_bundle: "signed-event-effects/lifecycle-bundle.json".to_string(),
        lifecycle_bundle_signature: "signed-event-effects/lifecycle-bundle.sig".to_string(),
        lifecycle_fact_set: "signed-event-effects/lifecycle-fact-set.json".to_string(),
        lifecycle_fact_set_signature: "signed-event-effects/lifecycle-fact-set.sig".to_string(),
    };

    // A REAL filesystem-backed ObjectStore -- the same `ObjectStore` trait the S3
    // (`object_store_sigv4::sigv4_object_store_method`) implementation satisfies. The
    // publisher and the service loader both take `&dyn ObjectStore` and cannot tell the
    // difference between this and S3.
    let root_dir = std::env::temp_dir().join(format!("issuer-v2-roundtrip-{}", std::process::id()));
    let store = ObjectStoreRegistry::new()
        .with_method(filesystem_object_store_method())
        .build(&ObjectStoreConfig {
            method: "filesystem".to_string(),
            settings: serde_json::json!({ "root_dir": root_dir }),
        })
        .expect("build filesystem object store");

    // PUBLISH: real serialize -> canonicalize -> sign -> write_object, four real files
    // written under root_dir, exactly what the operator-facing publish binary does.
    let publish_report = publish_signed_event_effect_state(
        store.as_ref(),
        &bundle,
        &fact_set,
        &keys,
        &seed,
        &pubkey,
    )
    .await
    .expect("real publish to filesystem object store");
    assert_eq!(publish_report.bundle_id, "bitfield-runtime-trial-lease-v2");
    assert_eq!(
        publish_report.fact_set_id,
        "bitfield-runtime-trial-lease-v2-facts"
    );

    // FETCH + VERIFY: the EXACT loader the check-license-online service calls on every
    // config refresh (fetch_and_verify_signed_event_effect_state_from_object_store is a
    // thin wrapper around this same function) -- real read_object calls against the
    // files just written, real signature verification, real lifecycle projection.
    let loaded = fetch_and_verify_signed_event_effect_state(store.as_ref(), &keys, &pubkey)
        .await
        .expect("fetch+verify the published v2 bundle back from the object store");

    assert_eq!(loaded.bundle.bundle_id, "bitfield-runtime-trial-lease-v2");

    // The loaded bundle must still carry the per-device `runtime_permission` grant rule
    // -- the whole reason this v2 bundle exists -- after the full publish/fetch trip.
    let rule_graph = loaded.rule_graph();
    assert!(
        rule_graph.emit.iter().any(|rule| rule
            .effects
            .iter()
            .any(|effect| effect.kind == "runtime_permission")),
        "loaded rule graph must still emit a runtime_permission effect after the object-store roundtrip"
    );

    // The lifecycle graph must still carry the protected-runtime-permission descriptor
    // attribute the issuer route reads to mint a per-device lease.
    assert!(
        loaded
            .bundle
            .lifecycle_graph
            .attributes
            .contains_key("protected_runtime_permission_descriptors"),
        "loaded lifecycle graph must still carry protected_runtime_permission_descriptors after the object-store roundtrip"
    );

    let _ = std::fs::remove_dir_all(&root_dir);
}

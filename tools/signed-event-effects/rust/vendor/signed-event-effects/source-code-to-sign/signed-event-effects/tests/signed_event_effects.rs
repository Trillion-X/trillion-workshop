use std::collections::BTreeMap;

use bitfield_crypto::Ed25519Signature;
use chrono::{DateTime, Utc};
use pretty_assertions::assert_eq;
use serde_json::{json, Value};
use signed_event_effects::{
    canonical_hash, evaluate_signed_event_effects, project_capability_effect_lifecycle_graph,
    project_capability_effect_lifecycle_graph_with_facts, sign_event_payload,
    validate_capability_effect_lifecycle_graph, CapabilityEffectLifecycleDependency,
    CapabilityEffectLifecycleGraph, CapabilityEffectLifecycleNode,
    CapabilityEffectLifecycleProjectionDescriptor, CapabilityEffectLifecycleProofDescriptor,
    ContentRef, EffectRule, EffectTemplate, EventEffectError, EventFact, EventPayload, FactField,
    FactSelector, Predicate, RejectionRule, RuleGraph, SignerAuthority, ValueRef, ValueSource,
};

fn ts(offset: u32) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(&format!("2026-05-14T00:00:{offset:02}Z"))
        .unwrap()
        .with_timezone(&Utc)
}

fn private_key(seed: u8) -> String {
    hex::encode([seed; 32])
}

fn graph() -> RuleGraph {
    let private_key = private_key(9);
    let public_key = Ed25519Signature::public_key_from_private(&private_key).unwrap();
    RuleGraph {
        authorities: vec![SignerAuthority {
            signer_id: "signer-a".to_string(),
            public_key_hex: public_key,
            namespaces: vec!["edge-case".to_string()],
        }],
        reject: vec![
            RejectionRule {
                rule_id: "reject-same-endpoints".to_string(),
                selectors: vec![selector("edge", "relates")],
                predicates: vec![Predicate::Equal {
                    left: field("edge", FactField::Subject),
                    right: field("edge", FactField::Object),
                }],
            },
            RejectionRule {
                rule_id: "reject-opposite-edge".to_string(),
                selectors: vec![selector("a", "relates"), selector("b", "relates")],
                predicates: vec![
                    Predicate::Equal {
                        left: field("a", FactField::Subject),
                        right: field("b", FactField::Object),
                    },
                    Predicate::Equal {
                        left: field("a", FactField::Object),
                        right: field("b", FactField::Subject),
                    },
                ],
            },
        ],
        emit: vec![
            EffectRule {
                rule_id: "joined-edge-and-terminal".to_string(),
                selectors: vec![
                    selector("edge", "relates"),
                    selector("terminal", "terminates"),
                ],
                predicates: vec![
                    Predicate::Equal {
                        left: field("edge", FactField::Object),
                        right: field("terminal", FactField::Subject),
                    },
                    Predicate::Equal {
                        left: attribute("edge", "token"),
                        right: attribute("terminal", "token"),
                    },
                    Predicate::NotEqual {
                        left: field("edge", FactField::Subject),
                        right: field("edge", FactField::Object),
                    },
                ],
                effects: vec![
                    effect("effect:alpha", "alpha"),
                    effect("effect:beta", "beta"),
                    effect("effect:gamma", "gamma"),
                ],
            },
            EffectRule {
                rule_id: "terminal-reversal".to_string(),
                selectors: vec![selector("terminal", "reverses")],
                predicates: Vec::new(),
                effects: vec![terminal_effect("effect:reversal", "reversal")],
            },
        ],
    }
}

fn selector(alias: &str, relation: &str) -> FactSelector {
    FactSelector {
        alias: alias.to_string(),
        subject: None,
        relation: Some(relation.to_string()),
        object: None,
        attributes: BTreeMap::new(),
    }
}

fn field(alias: &str, field: FactField) -> ValueRef {
    ValueRef {
        alias: alias.to_string(),
        field,
    }
}

fn attribute(alias: &str, key: &str) -> ValueRef {
    field(
        alias,
        FactField::Attribute {
            key: key.to_string(),
        },
    )
}

fn source_field(alias: &str, field: FactField) -> ValueSource {
    ValueSource::Field {
        value_ref: ValueRef {
            alias: alias.to_string(),
            field,
        },
    }
}

fn literal(value: impl Into<Value>) -> ValueSource {
    ValueSource::Literal {
        value: value.into(),
    }
}

fn effect(effect_id: &str, kind: &str) -> EffectTemplate {
    EffectTemplate {
        effect_id: vec![literal(effect_id), source_field("edge", FactField::Subject)],
        kind: kind.to_string(),
        subject: Some(source_field("edge", FactField::Subject)),
        object: Some(source_field("terminal", FactField::Object)),
        material: BTreeMap::from([
            (
                "token".to_string(),
                source_field(
                    "edge",
                    FactField::Attribute {
                        key: "token".to_string(),
                    },
                ),
            ),
            ("kind".to_string(), literal(kind.to_string())),
        ]),
    }
}

fn terminal_effect(effect_id: &str, kind: &str) -> EffectTemplate {
    EffectTemplate {
        effect_id: vec![
            literal(effect_id),
            source_field("terminal", FactField::Subject),
        ],
        kind: kind.to_string(),
        subject: Some(source_field("terminal", FactField::Subject)),
        object: Some(source_field("terminal", FactField::Object)),
        material: BTreeMap::from([
            (
                "token".to_string(),
                source_field(
                    "terminal",
                    FactField::Attribute {
                        key: "token".to_string(),
                    },
                ),
            ),
            ("kind".to_string(), literal(kind.to_string())),
        ]),
    }
}

fn signed(payload: EventPayload) -> signed_event_effects::SignedEvent {
    sign_event_payload(&payload, "signer-a", &private_key(9)).unwrap()
}

fn event(event_id: &str, second: u32, facts: Vec<EventFact>) -> EventPayload {
    EventPayload {
        event_id: event_id.to_string(),
        namespace: "edge-case".to_string(),
        occurred_at: ts(second),
        idempotency_key: format!("idem-{event_id}"),
        supersedes: Vec::new(),
        facts,
    }
}

fn fact(fact_id: &str, subject: &str, relation: &str, object: &str, token: &str) -> EventFact {
    EventFact {
        fact_id: fact_id.to_string(),
        subject: subject.to_string(),
        relation: relation.to_string(),
        object: object.to_string(),
        attributes: BTreeMap::from([("token".to_string(), json!(token))]),
    }
}

#[test]
fn signed_payload_verification_rejects_mutation() {
    let graph = graph();
    let mut event = signed(event(
        "event-a",
        1,
        vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
    ));
    event.payload.facts[0].object = "node-c".to_string();

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &[event]),
        Err(EventEffectError::EventSignatureInvalid { event_id }) if event_id == "event-a"
    ));
}

#[test]
fn one_joined_pattern_emits_multiple_effects_without_multiple_systems() {
    let graph = graph();
    let events = vec![
        signed(event(
            "event-a",
            1,
            vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
        )),
        signed(event(
            "event-b",
            2,
            vec![fact("fact-b", "node-b", "terminates", "node-c", "code-a")],
        )),
    ];

    let evaluation = evaluate_signed_event_effects(&graph, &events).unwrap();

    assert_eq!(evaluation.effects.len(), 3);
    assert_eq!(
        evaluation
            .effects
            .iter()
            .map(|effect| effect.kind.as_str())
            .collect::<Vec<_>>(),
        vec!["alpha", "beta", "gamma"]
    );
    assert!(evaluation
        .effects
        .iter()
        .all(|effect| !effect.proof.canonical_hash.is_empty()));
}

#[test]
fn duplicate_idempotency_same_key_different_payload_fails_closed() {
    let graph = graph();
    let mut second = event(
        "event-b",
        2,
        vec![fact("fact-b", "node-x", "relates", "node-y", "code-a")],
    );
    second.idempotency_key = "idem-event-a".to_string();
    let events = vec![
        signed(event(
            "event-a",
            1,
            vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
        )),
        signed(second),
    ];

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &events),
        Err(EventEffectError::IdempotencyConflict { idempotency_key })
            if idempotency_key == "idem-event-a"
    ));
}

#[test]
fn the_same_signed_event_delivered_twice_counts_once() {
    let graph = graph();
    let once = signed(event(
        "event-a",
        1,
        vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
    ));
    let single = evaluate_signed_event_effects(&graph, &[once.clone()]).unwrap();
    let twice = evaluate_signed_event_effects(&graph, &[once.clone(), once]).unwrap();

    assert_eq!(twice, single);
}

#[test]
fn the_same_event_id_with_different_bytes_fails_closed() {
    let graph = graph();
    let events = vec![
        signed(event(
            "event-a",
            1,
            vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
        )),
        signed(event(
            "event-a",
            1,
            vec![fact("fact-a", "node-a", "relates", "node-c", "code-a")],
        )),
    ];

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &events),
        Err(EventEffectError::EventIdDuplicate { event_id }) if event_id == "event-a"
    ));
}

#[test]
fn self_and_opposite_edges_are_rule_data_not_code_paths() {
    let graph = graph();
    let same_endpoint = vec![signed(event(
        "event-a",
        1,
        vec![fact("fact-a", "node-a", "relates", "node-a", "code-a")],
    ))];

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &same_endpoint),
        Err(EventEffectError::RuleRejected { rule_id }) if rule_id == "reject-same-endpoints"
    ));

    let opposite_edges = vec![
        signed(event(
            "event-a",
            1,
            vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
        )),
        signed(event(
            "event-b",
            2,
            vec![fact("fact-b", "node-b", "relates", "node-a", "code-a")],
        )),
    ];

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &opposite_edges),
        Err(EventEffectError::RuleRejected { rule_id }) if rule_id == "reject-opposite-edge"
    ));
}

#[test]
fn supersession_replays_to_current_effects_instead_of_old_effects() {
    let graph = graph();
    let mut reversal = event(
        "event-c",
        3,
        vec![fact("fact-c", "node-b", "reverses", "node-c", "code-a")],
    );
    reversal.supersedes.push("event-b".to_string());
    let events = vec![
        signed(event(
            "event-a",
            1,
            vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
        )),
        signed(event(
            "event-b",
            2,
            vec![fact("fact-b", "node-b", "terminates", "node-c", "code-a")],
        )),
        signed(reversal),
    ];

    let evaluation = evaluate_signed_event_effects(&graph, &events).unwrap();

    assert_eq!(evaluation.superseded_events["event-b"], "event-c");
    assert_eq!(evaluation.effects.len(), 1);
    assert_eq!(evaluation.effects[0].kind, "reversal");
}

#[test]
fn lifecycle_graph_contract_accepts_composed_content_nodes_and_projections() {
    let graph = lifecycle_graph();

    let validation = validate_capability_effect_lifecycle_graph(&graph).unwrap();

    assert!(validation.errors.is_empty());
    assert_eq!(validation.graph_hash, canonical_hash(&graph).unwrap());
}

#[test]
fn lifecycle_projection_set_is_a_checked_hot_path_view() {
    let graph = lifecycle_graph();

    let projection_set = project_capability_effect_lifecycle_graph(&graph).unwrap();

    assert_eq!(projection_set.graph_hash, canonical_hash(&graph).unwrap());
    assert!(projection_set.errors.is_empty());
    assert_eq!(projection_set.projections.len(), 2);
    assert!(projection_set
        .projections
        .iter()
        .all(|projection| projection.satisfied && projection.errors.is_empty()));
}

#[test]
fn lifecycle_projection_with_selectors_fails_closed_without_runtime_facts() {
    let graph = lifecycle_runtime_fact_graph(vec![Predicate::ValueEquals {
        left: attribute("ready", "token"),
        value: json!("green"),
    }]);

    let projection_set = project_capability_effect_lifecycle_graph_with_facts(&graph, &[]).unwrap();
    let projection = &projection_set.projections[0];

    assert!(!projection.satisfied);
    assert_eq!(projection.errors.len(), 1);
    assert_eq!(
        projection.errors[0].code,
        "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_FACTS_UNSATISFIED"
    );
    assert_eq!(
        projection.errors[0].attributes["reason"],
        json!("no_matching_fact")
    );
    assert_eq!(projection_set.errors, projection.errors);
}

#[test]
fn lifecycle_projection_with_selectors_is_satisfied_by_matching_runtime_facts() {
    let graph = lifecycle_runtime_fact_graph(vec![Predicate::ValueEquals {
        left: attribute("ready", "token"),
        value: json!("green"),
    }]);
    let facts = vec![fact("fact-ready", "node-b", "is-ready", "node-a", "green")];

    let projection_set =
        project_capability_effect_lifecycle_graph_with_facts(&graph, &facts).unwrap();
    let projection = &projection_set.projections[0];

    assert!(projection.satisfied);
    assert!(projection.errors.is_empty());
    assert!(projection_set.errors.is_empty());
}

#[test]
fn lifecycle_projection_predicate_mismatch_stays_unsatisfied() {
    let graph = lifecycle_runtime_fact_graph(vec![Predicate::ValueEquals {
        left: attribute("ready", "token"),
        value: json!("green"),
    }]);
    let facts = vec![fact("fact-ready", "node-b", "is-ready", "node-a", "red")];

    let projection_set =
        project_capability_effect_lifecycle_graph_with_facts(&graph, &facts).unwrap();
    let projection = &projection_set.projections[0];

    assert!(!projection.satisfied);
    assert_eq!(
        projection.errors[0].attributes["reason"],
        json!("predicate_not_satisfied")
    );
}

#[test]
fn lifecycle_projection_predicate_errors_become_lifecycle_error_facts() {
    let graph = lifecycle_runtime_fact_graph(vec![Predicate::ValueEquals {
        left: attribute("ready", "missing-token"),
        value: json!("green"),
    }]);
    let facts = vec![fact("fact-ready", "node-b", "is-ready", "node-a", "green")];

    let projection_set =
        project_capability_effect_lifecycle_graph_with_facts(&graph, &facts).unwrap();
    let projection = &projection_set.projections[0];

    assert!(!projection.satisfied);
    assert_eq!(
        projection.errors[0].code,
        "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_FACTS_UNSATISFIED"
    );
    assert!(projection.errors[0].attributes["reason"]
        .as_str()
        .unwrap()
        .contains("SIGNED_EVENT_EFFECTS_FACT_ATTRIBUTE_MISSING"));
}

#[test]
fn lifecycle_graph_contract_reports_missing_edges_as_error_facts() {
    let graph = CapabilityEffectLifecycleGraph {
        graph_id: "graph-a".to_string(),
        content_refs: vec![ContentRef {
            ref_id: "content-a".to_string(),
            multihash: "not-a-multihash".to_string(),
            media_type: None,
            attributes: BTreeMap::new(),
        }],
        nodes: vec![CapabilityEffectLifecycleNode {
            node_id: "node-a".to_string(),
            kind: "artifact".to_string(),
            content_ref_ids: vec!["missing-content".to_string()],
            attributes: BTreeMap::new(),
        }],
        dependencies: vec![CapabilityEffectLifecycleDependency {
            dependency_id: "dependency-a".to_string(),
            from_node_id: "node-a".to_string(),
            relation: "requires".to_string(),
            to_node_id: "missing-node".to_string(),
            attributes: BTreeMap::new(),
        }],
        proof_descriptors: vec![CapabilityEffectLifecycleProofDescriptor {
            proof_id: "proof-a".to_string(),
            node_id: "missing-proof-node".to_string(),
            kind: "reachable".to_string(),
            content_ref_ids: Vec::new(),
            attributes: BTreeMap::new(),
        }],
        projection_descriptors: vec![CapabilityEffectLifecycleProjectionDescriptor {
            projection_id: "projection-a".to_string(),
            kind: "admission".to_string(),
            node_ids: vec!["missing-projection-node".to_string()],
            selectors: Vec::new(),
            predicates: Vec::new(),
            effects: Vec::new(),
            attributes: BTreeMap::new(),
        }],
        attributes: BTreeMap::new(),
    };

    let validation = validate_capability_effect_lifecycle_graph(&graph).unwrap();
    let codes = validation
        .errors
        .iter()
        .map(|error| error.code.as_str())
        .collect::<Vec<_>>();

    assert!(codes.contains(&"SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_MULTIHASH_INVALID"));
    assert!(codes.contains(&"SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_MISSING"));
    assert_eq!(
        codes
            .iter()
            .filter(|code| **code == "SIGNED_EVENT_EFFECTS_LIFECYCLE_NODE_REF_MISSING")
            .count(),
        3
    );
    assert!(validation
        .errors
        .iter()
        .all(|error| !error.error_id.is_empty() && error.proof.canonical_hash == error.error_id));
}

#[test]
fn lifecycle_projection_set_never_hides_unsatisfied_graph_reasons() {
    let graph = CapabilityEffectLifecycleGraph {
        graph_id: "graph-a".to_string(),
        content_refs: Vec::new(),
        nodes: vec![CapabilityEffectLifecycleNode {
            node_id: "node-a".to_string(),
            kind: "artifact".to_string(),
            content_ref_ids: vec!["missing-content".to_string()],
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
    };

    let projection_set = project_capability_effect_lifecycle_graph(&graph).unwrap();
    let projection = &projection_set.projections[0];

    assert!(!projection.satisfied);
    assert_eq!(projection.errors, projection_set.errors);
    assert_eq!(
        projection.errors[0].code,
        "SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_MISSING"
    );
}

#[test]
fn primitive_source_has_no_product_or_program_vocabulary() {
    let source = include_str!("../src/lib.rs").to_ascii_lowercase();
    for forbidden in [
        "umos",
        "monetization",
        "deal",
        "account",
        "license",
        "activation",
        "checkout",
        "stripe",
        "referral",
        "coupon",
        "affiliate",
        "plan",
        "trial",
        "customer",
        "product",
        "package store",
        "command center",
    ] {
        assert!(
            !source.contains(forbidden),
            "lower primitive source leaked forbidden vocabulary: {forbidden}"
        );
    }
}

fn lifecycle_graph() -> CapabilityEffectLifecycleGraph {
    CapabilityEffectLifecycleGraph {
        graph_id: "graph-a".to_string(),
        content_refs: vec![
            ContentRef {
                ref_id: "content-a".to_string(),
                multihash: "1f:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                    .to_string(),
                media_type: Some("application/octet-stream".to_string()),
                attributes: BTreeMap::new(),
            },
            ContentRef {
                ref_id: "content-b".to_string(),
                multihash: "12:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                    .to_string(),
                media_type: Some("application/json".to_string()),
                attributes: BTreeMap::new(),
            },
        ],
        nodes: vec![
            CapabilityEffectLifecycleNode {
                node_id: "node-a".to_string(),
                kind: "artifact".to_string(),
                content_ref_ids: vec!["content-a".to_string()],
                attributes: BTreeMap::new(),
            },
            CapabilityEffectLifecycleNode {
                node_id: "node-b".to_string(),
                kind: "reachable-endpoint".to_string(),
                content_ref_ids: vec!["content-b".to_string()],
                attributes: BTreeMap::new(),
            },
        ],
        dependencies: vec![CapabilityEffectLifecycleDependency {
            dependency_id: "dependency-a".to_string(),
            from_node_id: "node-b".to_string(),
            relation: "requires".to_string(),
            to_node_id: "node-a".to_string(),
            attributes: BTreeMap::new(),
        }],
        proof_descriptors: vec![CapabilityEffectLifecycleProofDescriptor {
            proof_id: "proof-a".to_string(),
            node_id: "node-b".to_string(),
            kind: "probe".to_string(),
            content_ref_ids: vec!["content-b".to_string()],
            attributes: BTreeMap::new(),
        }],
        projection_descriptors: vec![
            CapabilityEffectLifecycleProjectionDescriptor {
                projection_id: "projection-a".to_string(),
                kind: "health".to_string(),
                node_ids: vec!["node-a".to_string(), "node-b".to_string()],
                selectors: Vec::new(),
                predicates: Vec::new(),
                effects: Vec::new(),
                attributes: BTreeMap::new(),
            },
            CapabilityEffectLifecycleProjectionDescriptor {
                projection_id: "projection-b".to_string(),
                kind: "admission".to_string(),
                node_ids: vec!["node-b".to_string()],
                selectors: Vec::new(),
                predicates: Vec::new(),
                effects: Vec::new(),
                attributes: BTreeMap::new(),
            },
        ],
        attributes: BTreeMap::new(),
    }
}

fn lifecycle_runtime_fact_graph(predicates: Vec<Predicate>) -> CapabilityEffectLifecycleGraph {
    let mut graph = lifecycle_graph();
    graph.projection_descriptors = vec![CapabilityEffectLifecycleProjectionDescriptor {
        projection_id: "projection-runtime".to_string(),
        kind: "readiness".to_string(),
        node_ids: vec!["node-b".to_string()],
        selectors: vec![FactSelector {
            alias: "ready".to_string(),
            subject: Some("node-b".to_string()),
            relation: Some("is-ready".to_string()),
            object: Some("node-a".to_string()),
            attributes: BTreeMap::new(),
        }],
        predicates,
        effects: Vec::new(),
        attributes: BTreeMap::new(),
    }];
    graph
}

use std::collections::BTreeMap;

use bitfield_crypto::Ed25519Signature;
use chrono::{DateTime, Utc};
use pretty_assertions::assert_eq;
use serde_json::{Value, json};
use signed_event_effects::{
    CapabilityEffectLifecycleDependency, CapabilityEffectLifecycleGraph,
    CapabilityEffectLifecycleNode, CapabilityEffectLifecycleProjectionDescriptor,
    CapabilityEffectLifecycleProofDescriptor, ContentRef, EffectRule, EffectTemplate,
    EventEffectError, EventFact, EventField, EventPayload, FactField, FactSelector, Predicate,
    RejectionRule, RuleGraph, SignerAuthority, ValueRef, ValueSource, canonical_hash,
    evaluate_signed_event_effects, project_capability_effect_lifecycle_graph,
    project_capability_effect_lifecycle_graph_with_facts, sign_event_payload, sign_rule_graph,
    validate_capability_effect_lifecycle_graph, verify_rule_graph,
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
        material_merge: Vec::new(),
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
        material_merge: Vec::new(),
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
    assert!(
        evaluation
            .effects
            .iter()
            .all(|effect| !effect.proof.canonical_hash.is_empty())
    );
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
    let single = evaluate_signed_event_effects(&graph, std::slice::from_ref(&once)).unwrap();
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

fn two_namespace_graph() -> RuleGraph {
    let mut graph = graph();
    graph.authorities.push(SignerAuthority {
        signer_id: "signer-b".to_string(),
        public_key_hex: Ed25519Signature::public_key_from_private(&private_key(7)).unwrap(),
        namespaces: vec!["elsewhere".to_string()],
    });
    graph
}

fn joined_pair() -> Vec<signed_event_effects::SignedEvent> {
    vec![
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
    ]
}

fn superseding(event_id: &str, second: u32, targets: &[&str]) -> EventPayload {
    let mut payload = event(event_id, second, Vec::new());
    payload.supersedes = targets.iter().map(|target| target.to_string()).collect();
    payload
}

#[test]
fn a_supersede_from_another_namespace_has_no_effect() {
    let graph = two_namespace_graph();
    let mut outsider = superseding("event-x", 3, &["event-b"]);
    outsider.namespace = "elsewhere".to_string();
    let outsider = sign_event_payload(&outsider, "signer-b", &private_key(7)).unwrap();
    let mut events = joined_pair();
    events.push(outsider);

    let evaluation = evaluate_signed_event_effects(&graph, &events).unwrap();

    assert!(evaluation.superseded_events.is_empty());
    assert_eq!(evaluation.effects.len(), 3);
}

#[test]
fn superseding_an_unknown_event_has_no_effect_and_is_not_reported() {
    let graph = graph();
    let mut events = joined_pair();
    events.push(signed(superseding("event-x", 3, &["event-never-seen"])));

    let evaluation = evaluate_signed_event_effects(&graph, &events).unwrap();

    assert!(evaluation.superseded_events.is_empty());
    assert_eq!(evaluation.effects.len(), 3);
}

#[test]
fn a_supersede_cycle_leaves_every_event_in_it_inactive() {
    let graph = graph();
    let mut first = event(
        "event-a",
        1,
        vec![fact("fact-a", "node-a", "relates", "node-b", "code-a")],
    );
    first.supersedes.push("event-b".to_string());
    let mut second = event(
        "event-b",
        2,
        vec![fact("fact-b", "node-b", "terminates", "node-c", "code-a")],
    );
    second.supersedes.push("event-a".to_string());
    let mut itself = event(
        "event-c",
        3,
        vec![fact("fact-c", "node-b", "reverses", "node-c", "code-a")],
    );
    itself.supersedes.push("event-c".to_string());

    let evaluation =
        evaluate_signed_event_effects(&graph, &[signed(first), signed(second), signed(itself)])
            .unwrap();

    assert_eq!(evaluation.superseded_events["event-a"], "event-b");
    assert_eq!(evaluation.superseded_events["event-b"], "event-a");
    assert_eq!(evaluation.superseded_events["event-c"], "event-c");
    assert!(evaluation.effects.is_empty());
}

#[test]
fn shuffled_event_order_gives_identical_evaluation() {
    let graph = graph();
    let mut events = joined_pair();
    events.push(signed(superseding("event-y", 3, &["event-b"])));
    events.push(signed(superseding("event-x", 4, &["event-b"])));
    let forward = evaluate_signed_event_effects(&graph, &events).unwrap();
    events.reverse();
    let backward = evaluate_signed_event_effects(&graph, &events).unwrap();
    events.rotate_left(1);
    let rotated = evaluate_signed_event_effects(&graph, &events).unwrap();

    assert_eq!(forward, backward);
    assert_eq!(forward, rotated);
    assert_eq!(forward.superseded_events["event-b"], "event-x");
}

#[test]
fn an_unknown_signer_is_refused() {
    let graph = graph();
    let stranger = sign_event_payload(
        &event("event-a", 1, Vec::new()),
        "signer-unknown",
        &private_key(9),
    )
    .unwrap();

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &[stranger]),
        Err(EventEffectError::SignerUnknown { signer_id }) if signer_id == "signer-unknown"
    ));
}

#[test]
fn a_signer_outside_its_namespaces_is_refused() {
    let graph = graph();
    let mut payload = event("event-a", 1, Vec::new());
    payload.namespace = "elsewhere".to_string();

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &[signed(payload)]),
        Err(EventEffectError::NamespaceUnauthorized { namespace, .. }) if namespace == "elsewhere"
    ));
}

#[test]
fn every_effect_proof_names_the_rule_set_that_made_it() {
    let graph = graph();
    let evaluation = evaluate_signed_event_effects(&graph, &joined_pair()).unwrap();
    let rule_set_hash = canonical_hash(&graph).unwrap();

    assert!(rule_set_hash.starts_with("1f:"));
    assert_eq!(evaluation.effects.len(), 3);
    assert!(
        evaluation
            .effects
            .iter()
            .all(|effect| effect.proof.rule_set_hash.as_deref() == Some(rule_set_hash.as_str()))
    );

    let mut changed = graph.clone();
    changed.emit.pop();
    let other = evaluate_signed_event_effects(&changed, &joined_pair()).unwrap();
    assert_ne!(
        other.effects[0].proof.rule_set_hash.as_deref(),
        Some(rule_set_hash.as_str())
    );
    assert_eq!(
        other.effects[0].proof.canonical_hash,
        evaluation.effects[0].proof.canonical_hash
    );
}

#[test]
fn many_unrelated_facts_leave_the_effects_identical() {
    let graph = graph();
    let alone = evaluate_signed_event_effects(&graph, &joined_pair()).unwrap();
    let mut events = joined_pair();
    for index in 0..400u32 {
        let facts = (0..50u32)
            .map(|item| {
                let id = format!("noise-{index}-{item}");
                fact(&id, &id, "unrelated", &format!("{id}-object"), "code-z")
            })
            .collect();
        events.push(signed(event(&format!("noise-{index}"), index % 60, facts)));
    }

    let crowded = evaluate_signed_event_effects(&graph, &events).unwrap();

    assert_eq!(crowded.effects, alone.effects);
    assert_eq!(crowded.event_hashes.len(), 402);
}

#[test]
fn a_signed_rule_set_verifies_only_against_its_owner_key() {
    let graph = graph();
    let signed_rules = sign_rule_graph(&graph, "owner", &private_key(5)).unwrap();
    let owner_key = Ed25519Signature::public_key_from_private(&private_key(5)).unwrap();
    let other_key = Ed25519Signature::public_key_from_private(&private_key(6)).unwrap();

    assert_eq!(
        verify_rule_graph(&signed_rules, &owner_key).unwrap(),
        &graph
    );
    assert!(matches!(
        verify_rule_graph(&signed_rules, &other_key),
        Err(EventEffectError::RuleGraphSignatureInvalid { signer_id }) if signer_id == "owner"
    ));
    let mut altered = signed_rules.clone();
    altered.rules.emit.pop();
    assert!(matches!(
        verify_rule_graph(&altered, &owner_key),
        Err(EventEffectError::RuleGraphSignatureInvalid { .. })
    ));
}

#[test]
fn an_effect_kept_before_rule_set_hashes_reads_back_with_none() {
    let kept = json!({
        "effect_id": "effect:alpha:node-a",
        "rule_id": "joined-edge-and-terminal",
        "kind": "alpha",
        "source_event_ids": ["event-a"],
        "material": {},
        "proof": {"canonical_hash": "1f:00"}
    });
    let effect: signed_event_effects::EffectRecord = serde_json::from_value(kept.clone()).unwrap();
    assert_eq!(effect.proof.rule_set_hash, None);
    assert_eq!(serde_json::to_value(&effect).unwrap(), kept);
}

fn copied_fact() -> EventFact {
    EventFact {
        fact_id: "fact-a".to_string(),
        subject: "node-a".to_string(),
        relation: "relates".to_string(),
        object: "node-b".to_string(),
        attributes: BTreeMap::from([
            ("token".to_string(), json!("code-a")),
            ("blank".to_string(), json!("  ")),
            ("nothing".to_string(), Value::Null),
            ("formula".to_string(), json!("from-the-fact")),
        ]),
    }
}

fn copying_graph(predicates: Vec<Predicate>) -> RuleGraph {
    let mut graph = graph();
    graph.reject.clear();
    graph.emit = vec![EffectRule {
        rule_id: "copy".to_string(),
        selectors: vec![selector("edge", "relates")],
        predicates,
        effects: vec![EffectTemplate {
            effect_id: vec![
                literal("copy"),
                ValueSource::Event {
                    alias: "edge".to_string(),
                    field: EventField::EventId,
                },
                source_field("edge", FactField::FactId),
            ],
            kind: "copied".to_string(),
            subject: Some(source_field("edge", FactField::Subject)),
            object: Some(source_field("edge", FactField::Object)),
            material_merge: vec![
                literal(json!({"formula": "constant", "weight": "constant"})),
                ValueSource::Attributes {
                    alias: "edge".to_string(),
                },
            ],
            material: BTreeMap::from([
                (
                    "event_id".to_string(),
                    ValueSource::Event {
                        alias: "edge".to_string(),
                        field: EventField::EventId,
                    },
                ),
                (
                    "occurred_at".to_string(),
                    ValueSource::Event {
                        alias: "edge".to_string(),
                        field: EventField::OccurredAt,
                    },
                ),
                (
                    "idempotency_key".to_string(),
                    ValueSource::Event {
                        alias: "edge".to_string(),
                        field: EventField::IdempotencyKey,
                    },
                ),
                (
                    "namespace".to_string(),
                    ValueSource::Event {
                        alias: "edge".to_string(),
                        field: EventField::Namespace,
                    },
                ),
                (
                    "fact_id".to_string(),
                    source_field("edge", FactField::FactId),
                ),
            ]),
        }],
    }];
    graph
}

#[test]
fn an_effect_copies_whole_attributes_and_event_fields_into_flat_material() {
    let graph = copying_graph(Vec::new());
    let evaluation =
        evaluate_signed_event_effects(&graph, &[signed(event("event-a", 1, vec![copied_fact()]))])
            .unwrap();

    assert_eq!(evaluation.effects.len(), 1);
    let effect = &evaluation.effects[0];
    assert_eq!(effect.effect_id, "copy:event-a:fact-a");
    assert_eq!(
        serde_json::to_value(&effect.material).unwrap(),
        json!({
            "token": "code-a",
            "blank": "  ",
            "nothing": null,
            "formula": "from-the-fact",
            "weight": "constant",
            "event_id": "event-a",
            "occurred_at": "2026-05-14T00:00:01Z",
            "idempotency_key": "idem-event-a",
            "namespace": "edge-case",
            "fact_id": "fact-a"
        })
    );
}

#[test]
fn a_material_merge_source_that_is_not_an_object_is_refused() {
    let mut graph = copying_graph(Vec::new());
    graph.emit[0].effects[0].material_merge = vec![literal("not-an-object")];

    assert!(matches!(
        evaluate_signed_event_effects(&graph, &[signed(event("event-a", 1, vec![copied_fact()]))]),
        Err(EventEffectError::EffectMaterialNotObject { rule_id }) if rule_id == "copy"
    ));
}

#[test]
fn value_in_matches_any_listed_value() {
    let pick = |values: Value| {
        let graph = copying_graph(vec![Predicate::ValueIn {
            left: field("edge", FactField::Object),
            values: serde_json::from_value(values).unwrap(),
        }]);
        evaluate_signed_event_effects(&graph, &[signed(event("event-a", 1, vec![copied_fact()]))])
            .unwrap()
            .effects
            .len()
    };
    assert_eq!(pick(json!(["node-x", "node-b"])), 1);
    assert_eq!(pick(json!(["node-x"])), 0);
    assert_eq!(pick(json!([])), 0);
}

#[test]
fn present_is_false_for_missing_null_and_blank_values() {
    let present = |key: &str| {
        let graph = copying_graph(vec![Predicate::Present {
            left: attribute("edge", key),
        }]);
        evaluate_signed_event_effects(&graph, &[signed(event("event-a", 1, vec![copied_fact()]))])
            .unwrap()
            .effects
            .len()
    };
    assert_eq!(present("token"), 1);
    assert_eq!(present("missing"), 0);
    assert_eq!(present("nothing"), 0);
    assert_eq!(present("blank"), 0);
}

#[test]
fn rule_values_round_trip_through_their_json_names() {
    let rule = json!({
        "rule_id": "r",
        "selectors": [{"alias": "a", "relation": "x"}],
        "predicates": [
            {"op": "value_in", "left": {"alias": "a", "field": {"field": "object"}}, "values": ["o"]},
            {"op": "present", "left": {"alias": "a", "field": {"field": "attribute", "key": "k"}}}
        ],
        "effects": [{
            "effect_id": [{"source": "event", "alias": "a", "field": "event_id"}, {"source": "field", "value_ref": {"alias": "a", "field": {"field": "fact_id"}}}],
            "kind": "k",
            "material_merge": [{"source": "attributes", "alias": "a"}],
            "material": {"at": {"source": "event", "alias": "a", "field": "occurred_at"}}
        }]
    });
    let parsed: EffectRule = serde_json::from_value(rule.clone()).unwrap();
    let back = serde_json::to_value(&parsed).unwrap();
    assert_eq!(back["predicates"], rule["predicates"]);
    assert_eq!(
        back["effects"][0]["material_merge"],
        rule["effects"][0]["material_merge"]
    );
    assert_eq!(
        back["effects"][0]["effect_id"],
        rule["effects"][0]["effect_id"]
    );
}

#[test]
fn every_error_has_a_stable_code() {
    let error = EventEffectError::SignerUnknown {
        signer_id: "x".to_string(),
    };
    assert_eq!(error.code(), "SIGNED_EVENT_EFFECTS_SIGNER_UNKNOWN");
    assert!(error.to_string().starts_with(error.code()));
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
    assert!(
        projection_set
            .projections
            .iter()
            .all(|projection| projection.satisfied && projection.errors.is_empty())
    );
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
    assert!(
        projection.errors[0].attributes["reason"]
            .as_str()
            .unwrap()
            .contains("SIGNED_EVENT_EFFECTS_FACT_ATTRIBUTE_MISSING")
    );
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

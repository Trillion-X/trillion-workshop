use std::collections::{BTreeMap, BTreeSet};

use bitfield_crypto::{Ed25519Signature, Multihash};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub type Attributes = BTreeMap<String, Value>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignerAuthority {
    pub signer_id: String,
    pub public_key_hex: String,
    #[serde(default)]
    pub namespaces: Vec<String>,
}

impl SignerAuthority {
    fn permits(&self, namespace: &str) -> bool {
        self.namespaces.is_empty() || self.namespaces.iter().any(|item| item == namespace)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuleGraph {
    #[serde(default)]
    pub authorities: Vec<SignerAuthority>,
    #[serde(default)]
    pub reject: Vec<RejectionRule>,
    #[serde(default)]
    pub emit: Vec<EffectRule>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleGraph {
    pub graph_id: String,
    #[serde(default)]
    pub content_refs: Vec<ContentRef>,
    #[serde(default)]
    pub nodes: Vec<CapabilityEffectLifecycleNode>,
    #[serde(default)]
    pub dependencies: Vec<CapabilityEffectLifecycleDependency>,
    #[serde(default)]
    pub proof_descriptors: Vec<CapabilityEffectLifecycleProofDescriptor>,
    #[serde(default)]
    pub projection_descriptors: Vec<CapabilityEffectLifecycleProjectionDescriptor>,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContentRef {
    pub ref_id: String,
    pub multihash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleNode {
    pub node_id: String,
    pub kind: String,
    #[serde(default)]
    pub content_ref_ids: Vec<String>,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleDependency {
    pub dependency_id: String,
    pub from_node_id: String,
    pub relation: String,
    pub to_node_id: String,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleProofDescriptor {
    pub proof_id: String,
    pub node_id: String,
    pub kind: String,
    #[serde(default)]
    pub content_ref_ids: Vec<String>,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleProjectionDescriptor {
    pub projection_id: String,
    pub kind: String,
    #[serde(default)]
    pub node_ids: Vec<String>,
    #[serde(default)]
    pub selectors: Vec<FactSelector>,
    #[serde(default)]
    pub predicates: Vec<Predicate>,
    #[serde(default)]
    pub effects: Vec<EffectTemplate>,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleValidation {
    pub graph_hash: String,
    #[serde(default)]
    pub errors: Vec<LifecycleErrorFact>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleProjectionSet {
    pub graph_hash: String,
    #[serde(default)]
    pub projections: Vec<CapabilityEffectLifecycleProjection>,
    #[serde(default)]
    pub errors: Vec<LifecycleErrorFact>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CapabilityEffectLifecycleProjection {
    pub projection_id: String,
    pub kind: String,
    pub graph_hash: String,
    #[serde(default)]
    pub node_ids: Vec<String>,
    pub satisfied: bool,
    #[serde(default)]
    pub errors: Vec<LifecycleErrorFact>,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LifecycleErrorFact {
    pub error_id: String,
    pub code: String,
    pub subject: String,
    pub relation: String,
    pub object: String,
    #[serde(default)]
    pub attributes: Attributes,
    pub proof: HashProof,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignatureProof {
    pub signer_id: String,
    pub signature_hex: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SignedRuleGraph {
    pub rules: RuleGraph,
    pub proof: SignatureProof,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SignedEvent {
    pub payload: EventPayload,
    pub proof: SignatureProof,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventPayload {
    pub event_id: String,
    pub namespace: String,
    pub occurred_at: DateTime<Utc>,
    pub idempotency_key: String,
    #[serde(default)]
    pub supersedes: Vec<String>,
    #[serde(default)]
    pub facts: Vec<EventFact>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventFact {
    pub fact_id: String,
    pub subject: String,
    pub relation: String,
    pub object: String,
    #[serde(default)]
    pub attributes: Attributes,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FactSelector {
    pub alias: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<String>,
    #[serde(default)]
    pub attributes: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RejectionRule {
    pub rule_id: String,
    #[serde(default)]
    pub selectors: Vec<FactSelector>,
    #[serde(default)]
    pub predicates: Vec<Predicate>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectRule {
    pub rule_id: String,
    #[serde(default)]
    pub selectors: Vec<FactSelector>,
    #[serde(default)]
    pub predicates: Vec<Predicate>,
    #[serde(default)]
    pub effects: Vec<EffectTemplate>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Predicate {
    All {
        predicates: Vec<Predicate>,
    },
    Any {
        predicates: Vec<Predicate>,
    },
    Not {
        predicate: Box<Predicate>,
    },
    Equal {
        left: ValueRef,
        right: ValueRef,
    },
    NotEqual {
        left: ValueRef,
        right: ValueRef,
    },
    ValueEquals {
        left: ValueRef,
        value: Value,
    },
    ValueNotEquals {
        left: ValueRef,
        value: Value,
    },
    /// True when the value equals one of `values`.
    ValueIn {
        left: ValueRef,
        values: Vec<Value>,
    },
    /// True when the value exists, is not null and is not blank text.
    Present {
        left: ValueRef,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValueRef {
    pub alias: String,
    pub field: FactField,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "field", rename_all = "snake_case")]
pub enum FactField {
    Subject,
    Relation,
    Object,
    FactId,
    Attribute { key: String },
}

/// A field of the event that carries a bound fact.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventField {
    EventId,
    Namespace,
    OccurredAt,
    IdempotencyKey,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectTemplate {
    pub effect_id: Vec<ValueSource>,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<ValueSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<ValueSource>,
    /// Objects merged into the material in order, before `material`'s own
    /// keys; a later object's key replaces an earlier one's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub material_merge: Vec<ValueSource>,
    #[serde(default)]
    pub material: BTreeMap<String, ValueSource>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum ValueSource {
    Literal {
        value: Value,
    },
    Field {
        value_ref: ValueRef,
    },
    /// The whole attribute map of the bound fact, as one object.
    Attributes {
        alias: String,
    },
    /// A field of the event that carries the bound fact.
    Event {
        alias: String,
        field: EventField,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Evaluation {
    pub event_hashes: BTreeMap<String, String>,
    pub superseded_events: BTreeMap<String, String>,
    pub effects: Vec<EffectRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectRecord {
    pub effect_id: String,
    pub rule_id: String,
    pub kind: String,
    pub source_event_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<String>,
    #[serde(default)]
    pub material: Attributes,
    pub proof: HashProof,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HashProof {
    pub canonical_hash: String,
    /// On an effect: the BLAKE3 multihash of the canonical bytes of the rule
    /// graph that produced it. Every effect this crate evaluates carries it;
    /// an effect kept before it was recorded, and every lifecycle error fact,
    /// has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_set_hash: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum EventEffectError {
    #[error("SIGNED_EVENT_EFFECTS_CANONICAL_BYTES_FAILED: {0}")]
    CanonicalBytesFailed(String),

    #[error("SIGNED_EVENT_EFFECTS_SIGNER_UNKNOWN: {signer_id}")]
    SignerUnknown { signer_id: String },

    #[error(
        "SIGNED_EVENT_EFFECTS_NAMESPACE_UNAUTHORIZED: signer={signer_id} namespace={namespace}"
    )]
    NamespaceUnauthorized {
        signer_id: String,
        namespace: String,
    },

    #[error("SIGNED_EVENT_EFFECTS_EVENT_SIGNATURE_INVALID: event={event_id}")]
    EventSignatureInvalid { event_id: String },

    #[error("SIGNED_EVENT_EFFECTS_EVENT_ID_DUPLICATE: event={event_id}")]
    EventIdDuplicate { event_id: String },

    #[error("SIGNED_EVENT_EFFECTS_IDEMPOTENCY_CONFLICT: key={idempotency_key}")]
    IdempotencyConflict { idempotency_key: String },

    #[error("SIGNED_EVENT_EFFECTS_RULE_REJECTED: rule={rule_id}")]
    RuleRejected { rule_id: String },

    #[error("SIGNED_EVENT_EFFECTS_FACT_ALIAS_MISSING: alias={alias}")]
    FactAliasMissing { alias: String },

    #[error("SIGNED_EVENT_EFFECTS_FACT_ATTRIBUTE_MISSING: alias={alias} key={key}")]
    FactAttributeMissing { alias: String, key: String },

    #[error("SIGNED_EVENT_EFFECTS_EFFECT_ID_EMPTY: rule={rule_id}")]
    EffectIdEmpty { rule_id: String },

    #[error("SIGNED_EVENT_EFFECTS_RULE_GRAPH_SIGNATURE_INVALID: signer={signer_id}")]
    RuleGraphSignatureInvalid { signer_id: String },

    #[error("SIGNED_EVENT_EFFECTS_EVENT_FIELD_MISSING: alias={alias}")]
    EventFieldMissing { alias: String },

    #[error("SIGNED_EVENT_EFFECTS_EFFECT_MATERIAL_NOT_OBJECT: rule={rule_id}")]
    EffectMaterialNotObject { rule_id: String },
}

impl EventEffectError {
    /// The stable machine code that also begins this error's text.
    pub fn code(&self) -> &'static str {
        match self {
            Self::CanonicalBytesFailed(_) => "SIGNED_EVENT_EFFECTS_CANONICAL_BYTES_FAILED",
            Self::SignerUnknown { .. } => "SIGNED_EVENT_EFFECTS_SIGNER_UNKNOWN",
            Self::NamespaceUnauthorized { .. } => "SIGNED_EVENT_EFFECTS_NAMESPACE_UNAUTHORIZED",
            Self::EventSignatureInvalid { .. } => "SIGNED_EVENT_EFFECTS_EVENT_SIGNATURE_INVALID",
            Self::EventIdDuplicate { .. } => "SIGNED_EVENT_EFFECTS_EVENT_ID_DUPLICATE",
            Self::IdempotencyConflict { .. } => "SIGNED_EVENT_EFFECTS_IDEMPOTENCY_CONFLICT",
            Self::RuleRejected { .. } => "SIGNED_EVENT_EFFECTS_RULE_REJECTED",
            Self::FactAliasMissing { .. } => "SIGNED_EVENT_EFFECTS_FACT_ALIAS_MISSING",
            Self::FactAttributeMissing { .. } => "SIGNED_EVENT_EFFECTS_FACT_ATTRIBUTE_MISSING",
            Self::EffectIdEmpty { .. } => "SIGNED_EVENT_EFFECTS_EFFECT_ID_EMPTY",
            Self::RuleGraphSignatureInvalid { .. } => {
                "SIGNED_EVENT_EFFECTS_RULE_GRAPH_SIGNATURE_INVALID"
            }
            Self::EventFieldMissing { .. } => "SIGNED_EVENT_EFFECTS_EVENT_FIELD_MISSING",
            Self::EffectMaterialNotObject { .. } => {
                "SIGNED_EVENT_EFFECTS_EFFECT_MATERIAL_NOT_OBJECT"
            }
        }
    }
}

pub type Result<T> = std::result::Result<T, EventEffectError>;

pub fn sign_event_payload(
    payload: &EventPayload,
    signer_id: impl Into<String>,
    private_key_hex: &str,
) -> Result<SignedEvent> {
    let bytes = canonical_bytes(payload)?;
    let signature_hex = Ed25519Signature::sign(&bytes, private_key_hex).map_err(|_| {
        EventEffectError::EventSignatureInvalid {
            event_id: payload.event_id.clone(),
        }
    })?;
    Ok(SignedEvent {
        payload: payload.clone(),
        proof: SignatureProof {
            signer_id: signer_id.into(),
            signature_hex,
        },
    })
}

/// Signs the canonical bytes of a rule graph, so a reader holding the owner's
/// public key can prove which rules were in force.
pub fn sign_rule_graph(
    rules: &RuleGraph,
    signer_id: impl Into<String>,
    private_key_hex: &str,
) -> Result<SignedRuleGraph> {
    let signer_id = signer_id.into();
    let signature_hex =
        Ed25519Signature::sign(&canonical_bytes(rules)?, private_key_hex).map_err(|_| {
            EventEffectError::RuleGraphSignatureInvalid {
                signer_id: signer_id.clone(),
            }
        })?;
    Ok(SignedRuleGraph {
        rules: rules.clone(),
        proof: SignatureProof {
            signer_id,
            signature_hex,
        },
    })
}

/// Returns the rule graph only when its signature matches the owner key the
/// caller names.
pub fn verify_rule_graph<'a>(
    signed: &'a SignedRuleGraph,
    owner_public_key_hex: &str,
) -> Result<&'a RuleGraph> {
    Ed25519Signature::verify(
        &canonical_bytes(&signed.rules)?,
        &signed.proof.signature_hex,
        owner_public_key_hex,
    )
    .map_err(|_| EventEffectError::RuleGraphSignatureInvalid {
        signer_id: signed.proof.signer_id.clone(),
    })?;
    Ok(&signed.rules)
}

pub fn evaluate_signed_event_effects(
    graph: &RuleGraph,
    events: &[SignedEvent],
) -> Result<Evaluation> {
    let mut event_hashes = BTreeMap::new();
    let mut idempotency = BTreeMap::<String, String>::new();
    let mut event_ids = BTreeSet::new();

    let mut admitted: Vec<SignedEvent> = Vec::with_capacity(events.len());
    for event in events {
        let event_hash = verify_event(graph, event)?;
        if !event_ids.insert(event.payload.event_id.clone()) {
            // The same signed bytes delivered again are the same event: count it once.
            // The same id with different bytes is a conflict and fails closed.
            if event_hashes.get(&event.payload.event_id) == Some(&event_hash) {
                continue;
            }
            return Err(EventEffectError::EventIdDuplicate {
                event_id: event.payload.event_id.clone(),
            });
        }
        let previous_hash =
            idempotency.insert(event.payload.idempotency_key.clone(), event_hash.clone());
        if previous_hash.is_some_and(|previous_hash| previous_hash != event_hash) {
            return Err(EventEffectError::IdempotencyConflict {
                idempotency_key: event.payload.idempotency_key.clone(),
            });
        }
        event_hashes.insert(event.payload.event_id.clone(), event_hash);
        admitted.push(event.clone());
    }

    let superseded_events = supersede_map(&admitted);
    let facts = active_facts(&admitted, &superseded_events);
    let rule_set_hash = canonical_hash(graph)?;

    for rule in &graph.reject {
        for bindings in bind_selectors(&rule.selectors, &facts) {
            if predicates_match(&rule.predicates, &bindings)? {
                return Err(EventEffectError::RuleRejected {
                    rule_id: rule.rule_id.clone(),
                });
            }
        }
    }

    let mut effects = Vec::new();
    for rule in &graph.emit {
        for bindings in bind_selectors(&rule.selectors, &facts) {
            if !predicates_match(&rule.predicates, &bindings)? {
                continue;
            }
            for template in &rule.effects {
                effects.push(effect_from_template(
                    rule,
                    template,
                    &bindings,
                    &rule_set_hash,
                )?);
            }
        }
    }
    effects.sort_by(|left, right| {
        (&left.effect_id, &left.rule_id, &left.source_event_ids).cmp(&(
            &right.effect_id,
            &right.rule_id,
            &right.source_event_ids,
        ))
    });
    effects.dedup_by(|left, right| {
        left.effect_id == right.effect_id
            && left.rule_id == right.rule_id
            && left.source_event_ids == right.source_event_ids
    });

    Ok(Evaluation {
        event_hashes,
        superseded_events,
        effects,
    })
}

pub fn validate_capability_effect_lifecycle_graph(
    graph: &CapabilityEffectLifecycleGraph,
) -> Result<CapabilityEffectLifecycleValidation> {
    let graph_hash = canonical_hash(graph)?;
    let mut errors = Vec::new();

    if graph.graph_id.trim().is_empty() {
        push_lifecycle_error(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_GRAPH_ID_EMPTY",
            "graph",
            "has_identifier",
            "",
            Attributes::new(),
        )?;
    }

    let mut content_ref_ids = BTreeSet::new();
    for content_ref in &graph.content_refs {
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_ID_EMPTY",
            "content_ref",
            &content_ref.ref_id,
        )?;
        if !content_ref.ref_id.trim().is_empty()
            && !content_ref_ids.insert(content_ref.ref_id.clone())
        {
            push_lifecycle_error(
                &mut errors,
                &graph_hash,
                "SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_ID_DUPLICATE",
                &content_ref.ref_id,
                "identifies",
                "content_ref",
                Attributes::new(),
            )?;
        }
        if Multihash::from_code_hex(&content_ref.multihash).is_err() {
            push_lifecycle_error(
                &mut errors,
                &graph_hash,
                "SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_MULTIHASH_INVALID",
                &content_ref.ref_id,
                "has_multihash",
                &content_ref.multihash,
                Attributes::new(),
            )?;
        }
    }

    let mut node_ids = BTreeSet::new();
    for node in &graph.nodes {
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_NODE_ID_EMPTY",
            "node",
            &node.node_id,
        )?;
        if !node.node_id.trim().is_empty() && !node_ids.insert(node.node_id.clone()) {
            push_lifecycle_error(
                &mut errors,
                &graph_hash,
                "SIGNED_EVENT_EFFECTS_LIFECYCLE_NODE_ID_DUPLICATE",
                &node.node_id,
                "identifies",
                "node",
                Attributes::new(),
            )?;
        }
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_NODE_KIND_EMPTY",
            &node.node_id,
            &node.kind,
        )?;
        for content_ref_id in &node.content_ref_ids {
            check_content_ref_exists(
                &mut errors,
                &graph_hash,
                &content_ref_ids,
                &node.node_id,
                "requires_content_ref",
                content_ref_id,
            )?;
        }
    }

    let mut dependency_ids = BTreeSet::new();
    for dependency in &graph.dependencies {
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_DEPENDENCY_ID_EMPTY",
            "dependency",
            &dependency.dependency_id,
        )?;
        if !dependency.dependency_id.trim().is_empty()
            && !dependency_ids.insert(dependency.dependency_id.clone())
        {
            push_lifecycle_error(
                &mut errors,
                &graph_hash,
                "SIGNED_EVENT_EFFECTS_LIFECYCLE_DEPENDENCY_ID_DUPLICATE",
                &dependency.dependency_id,
                "identifies",
                "dependency",
                Attributes::new(),
            )?;
        }
        check_node_exists(
            &mut errors,
            &graph_hash,
            &node_ids,
            &dependency.dependency_id,
            "from_node",
            &dependency.from_node_id,
        )?;
        check_node_exists(
            &mut errors,
            &graph_hash,
            &node_ids,
            &dependency.dependency_id,
            "to_node",
            &dependency.to_node_id,
        )?;
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_DEPENDENCY_RELATION_EMPTY",
            &dependency.dependency_id,
            &dependency.relation,
        )?;
    }

    let mut proof_ids = BTreeSet::new();
    for proof in &graph.proof_descriptors {
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROOF_ID_EMPTY",
            "proof",
            &proof.proof_id,
        )?;
        if !proof.proof_id.trim().is_empty() && !proof_ids.insert(proof.proof_id.clone()) {
            push_lifecycle_error(
                &mut errors,
                &graph_hash,
                "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROOF_ID_DUPLICATE",
                &proof.proof_id,
                "identifies",
                "proof",
                Attributes::new(),
            )?;
        }
        check_node_exists(
            &mut errors,
            &graph_hash,
            &node_ids,
            &proof.proof_id,
            "proves_node",
            &proof.node_id,
        )?;
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROOF_KIND_EMPTY",
            &proof.proof_id,
            &proof.kind,
        )?;
        for content_ref_id in &proof.content_ref_ids {
            check_content_ref_exists(
                &mut errors,
                &graph_hash,
                &content_ref_ids,
                &proof.proof_id,
                "requires_content_ref",
                content_ref_id,
            )?;
        }
    }

    let mut projection_ids = BTreeSet::new();
    for projection in &graph.projection_descriptors {
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_ID_EMPTY",
            "projection",
            &projection.projection_id,
        )?;
        if !projection.projection_id.trim().is_empty()
            && !projection_ids.insert(projection.projection_id.clone())
        {
            push_lifecycle_error(
                &mut errors,
                &graph_hash,
                "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_ID_DUPLICATE",
                &projection.projection_id,
                "identifies",
                "projection",
                Attributes::new(),
            )?;
        }
        check_lifecycle_id(
            &mut errors,
            &graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_KIND_EMPTY",
            &projection.projection_id,
            &projection.kind,
        )?;
        for node_id in &projection.node_ids {
            check_node_exists(
                &mut errors,
                &graph_hash,
                &node_ids,
                &projection.projection_id,
                "projects_node",
                node_id,
            )?;
        }
    }

    errors.sort_by(|left, right| {
        (
            &left.code,
            &left.subject,
            &left.relation,
            &left.object,
            &left.error_id,
        )
            .cmp(&(
                &right.code,
                &right.subject,
                &right.relation,
                &right.object,
                &right.error_id,
            ))
    });

    Ok(CapabilityEffectLifecycleValidation { graph_hash, errors })
}

pub fn project_capability_effect_lifecycle_graph(
    graph: &CapabilityEffectLifecycleGraph,
) -> Result<CapabilityEffectLifecycleProjectionSet> {
    project_capability_effect_lifecycle_graph_with_facts(graph, &[])
}

pub fn project_capability_effect_lifecycle_graph_with_facts(
    graph: &CapabilityEffectLifecycleGraph,
    facts: &[EventFact],
) -> Result<CapabilityEffectLifecycleProjectionSet> {
    let validation = validate_capability_effect_lifecycle_graph(graph)?;
    let indexed_facts = index_lifecycle_projection_facts(facts);
    let mut projection_set_errors = validation.errors.clone();
    let projections = graph
        .projection_descriptors
        .iter()
        .map(|descriptor| {
            let mut errors = validation.errors.clone();
            if validation.errors.is_empty() && lifecycle_projection_uses_facts(descriptor) {
                errors.extend(lifecycle_projection_fact_errors(
                    &validation.graph_hash,
                    descriptor,
                    &indexed_facts,
                )?);
            }
            projection_set_errors.extend(errors.iter().cloned());
            Ok(CapabilityEffectLifecycleProjection {
                projection_id: descriptor.projection_id.clone(),
                kind: descriptor.kind.clone(),
                graph_hash: validation.graph_hash.clone(),
                node_ids: descriptor.node_ids.clone(),
                satisfied: errors.is_empty(),
                errors,
                attributes: descriptor.attributes.clone(),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    sort_and_dedup_lifecycle_errors(&mut projection_set_errors);
    Ok(CapabilityEffectLifecycleProjectionSet {
        graph_hash: validation.graph_hash,
        projections,
        errors: projection_set_errors,
    })
}

fn index_lifecycle_projection_facts(facts: &[EventFact]) -> Vec<IndexedFact> {
    facts
        .iter()
        .cloned()
        .map(|fact| IndexedFact {
            source_event_id: fact.fact_id.clone(),
            event: None,
            fact,
        })
        .collect()
}

fn lifecycle_projection_uses_facts(
    descriptor: &CapabilityEffectLifecycleProjectionDescriptor,
) -> bool {
    !descriptor.selectors.is_empty() || !descriptor.predicates.is_empty()
}

fn lifecycle_projection_fact_errors(
    graph_hash: &str,
    descriptor: &CapabilityEffectLifecycleProjectionDescriptor,
    facts: &[IndexedFact],
) -> Result<Vec<LifecycleErrorFact>> {
    let bindings = bind_selectors(&descriptor.selectors, facts);
    if bindings.is_empty() {
        return lifecycle_projection_unsatisfied_errors(graph_hash, descriptor, "no_matching_fact");
    }
    let mut predicate_error = None;
    for binding in &bindings {
        match predicates_match(&descriptor.predicates, binding) {
            Ok(true) => return Ok(Vec::new()),
            Ok(false) => {}
            Err(error) => {
                predicate_error = Some(error);
                break;
            }
        }
    }
    let reason = predicate_error
        .as_ref()
        .map(|error| error.to_string())
        .unwrap_or_else(|| "predicate_not_satisfied".to_string());
    lifecycle_projection_unsatisfied_errors(graph_hash, descriptor, &reason)
}

fn lifecycle_projection_unsatisfied_errors(
    graph_hash: &str,
    descriptor: &CapabilityEffectLifecycleProjectionDescriptor,
    reason: &str,
) -> Result<Vec<LifecycleErrorFact>> {
    let mut errors = Vec::new();
    push_lifecycle_error(
        &mut errors,
        graph_hash,
        "SIGNED_EVENT_EFFECTS_LIFECYCLE_PROJECTION_FACTS_UNSATISFIED",
        &descriptor.projection_id,
        "requires_facts",
        &descriptor.kind,
        lifecycle_projection_error_attributes(descriptor, reason),
    )?;
    Ok(errors)
}

fn lifecycle_projection_error_attributes(
    descriptor: &CapabilityEffectLifecycleProjectionDescriptor,
    reason: &str,
) -> Attributes {
    let mut attributes = Attributes::new();
    attributes.insert(
        "node_ids".to_string(),
        Value::Array(
            descriptor
                .node_ids
                .iter()
                .cloned()
                .map(Value::String)
                .collect(),
        ),
    );
    attributes.insert(
        "selector_count".to_string(),
        Value::Number(serde_json::Number::from(descriptor.selectors.len())),
    );
    attributes.insert(
        "predicate_count".to_string(),
        Value::Number(serde_json::Number::from(descriptor.predicates.len())),
    );
    attributes.insert("reason".to_string(), Value::String(reason.to_string()));
    attributes
}

fn sort_and_dedup_lifecycle_errors(errors: &mut Vec<LifecycleErrorFact>) {
    errors.sort_by(|left, right| {
        (
            &left.code,
            &left.subject,
            &left.relation,
            &left.object,
            &left.error_id,
        )
            .cmp(&(
                &right.code,
                &right.subject,
                &right.relation,
                &right.object,
                &right.error_id,
            ))
    });
    errors.dedup_by(|left, right| left.error_id == right.error_id);
}

pub fn canonical_hash<T: Serialize>(value: &T) -> Result<String> {
    Ok(Multihash::blake3(&canonical_bytes(value)?).to_code_hex())
}

pub fn canonical_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    ciborium::into_writer(value, &mut bytes)
        .map_err(|error| EventEffectError::CanonicalBytesFailed(error.to_string()))?;
    Ok(bytes)
}

fn verify_event(graph: &RuleGraph, event: &SignedEvent) -> Result<String> {
    let authority = graph
        .authorities
        .iter()
        .find(|authority| authority.signer_id == event.proof.signer_id)
        .ok_or_else(|| EventEffectError::SignerUnknown {
            signer_id: event.proof.signer_id.clone(),
        })?;
    if !authority.permits(&event.payload.namespace) {
        return Err(EventEffectError::NamespaceUnauthorized {
            signer_id: event.proof.signer_id.clone(),
            namespace: event.payload.namespace.clone(),
        });
    }
    let bytes = canonical_bytes(&event.payload)?;
    Ed25519Signature::verify(
        &bytes,
        &event.proof.signature_hex,
        &authority.public_key_hex,
    )
    .map_err(|_| EventEffectError::EventSignatureInvalid {
        event_id: event.payload.event_id.clone(),
    })?;
    canonical_hash(&event.payload)
}

/// Maps each superseded event id to the event that superseded it.
///
/// A supersede takes effect only on an admitted event in the superseding
/// event's own namespace (whose signer `verify_event` already checked for that
/// namespace). An unknown id is ignored. Every event in a supersede cycle,
/// including an event that names itself, is inactive. When several events
/// supersede the same one, the least event id is reported, so the answer does
/// not depend on input order.
fn supersede_map(admitted: &[SignedEvent]) -> BTreeMap<String, String> {
    let namespaces = admitted
        .iter()
        .map(|event| {
            (
                event.payload.event_id.as_str(),
                event.payload.namespace.as_str(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let mut superseded = BTreeMap::<String, String>::new();
    for event in admitted {
        let by = &event.payload.event_id;
        for target in &event.payload.supersedes {
            if namespaces.get(target.as_str()) != Some(&event.payload.namespace.as_str()) {
                continue;
            }
            superseded
                .entry(target.clone())
                .and_modify(|current| {
                    if by < current {
                        current.clone_from(by);
                    }
                })
                .or_insert_with(|| by.clone());
        }
    }
    superseded
}

#[derive(Debug, Clone, PartialEq)]
struct IndexedFact {
    source_event_id: String,
    /// The carrying event's fields; facts given without an event have none.
    event: Option<EventHeader>,
    fact: EventFact,
}

#[derive(Debug, Clone, PartialEq)]
struct EventHeader {
    namespace: String,
    occurred_at: DateTime<Utc>,
    idempotency_key: String,
}

type Bindings<'a> = BTreeMap<&'a str, &'a IndexedFact>;
fn active_facts(
    events: &[SignedEvent],
    superseded_events: &BTreeMap<String, String>,
) -> Vec<IndexedFact> {
    events
        .iter()
        .filter(|event| !superseded_events.contains_key(&event.payload.event_id))
        .flat_map(|event| {
            event.payload.facts.iter().cloned().map(|fact| IndexedFact {
                source_event_id: event.payload.event_id.clone(),
                event: Some(EventHeader {
                    namespace: event.payload.namespace.clone(),
                    occurred_at: event.payload.occurred_at,
                    idempotency_key: event.payload.idempotency_key.clone(),
                }),
                fact,
            })
        })
        .collect()
}

/// Positions of facts by each exact field a selector can fix.
struct FactIndex<'a> {
    by_subject: BTreeMap<&'a str, Vec<usize>>,
    by_relation: BTreeMap<&'a str, Vec<usize>>,
    by_object: BTreeMap<&'a str, Vec<usize>>,
}

impl<'a> FactIndex<'a> {
    fn new(facts: &'a [IndexedFact]) -> Self {
        let mut index = Self {
            by_subject: BTreeMap::new(),
            by_relation: BTreeMap::new(),
            by_object: BTreeMap::new(),
        };
        for (position, indexed) in facts.iter().enumerate() {
            let fact = &indexed.fact;
            index
                .by_subject
                .entry(&fact.subject)
                .or_default()
                .push(position);
            index
                .by_relation
                .entry(&fact.relation)
                .or_default()
                .push(position);
            index
                .by_object
                .entry(&fact.object)
                .or_default()
                .push(position);
        }
        index
    }

    /// The facts a selector matches, in input order, read from the smallest
    /// list among the fields it fixes; a selector fixing no field reads all.
    fn candidates(
        &self,
        selector: &FactSelector,
        facts: &'a [IndexedFact],
    ) -> Vec<&'a IndexedFact> {
        let fixed = [
            (&selector.subject, &self.by_subject),
            (&selector.relation, &self.by_relation),
            (&selector.object, &self.by_object),
        ];
        let mut smallest: Option<&[usize]> = None;
        for (value, by_value) in fixed {
            let Some(value) = value else { continue };
            let positions = by_value.get(value.as_str()).map_or(&[][..], Vec::as_slice);
            if smallest.is_none_or(|current| positions.len() < current.len()) {
                smallest = Some(positions);
            }
        }
        match smallest {
            Some(positions) => positions
                .iter()
                .map(|position| &facts[*position])
                .filter(|indexed| selector_matches(selector, &indexed.fact))
                .collect(),
            None => facts
                .iter()
                .filter(|indexed| selector_matches(selector, &indexed.fact))
                .collect(),
        }
    }
}

/// Joins selectors over facts. Each selector's candidates come from the index
/// once, before the join, so the cost follows the facts each selector matches,
/// never every fact for every partial binding.
fn bind_selectors<'a>(
    selectors: &'a [FactSelector],
    facts: &'a [IndexedFact],
) -> Vec<Bindings<'a>> {
    fn bind_next<'a>(
        selectors: &'a [FactSelector],
        candidates: &[Vec<&'a IndexedFact>],
        index: usize,
        current: &mut Bindings<'a>,
        out: &mut Vec<Bindings<'a>>,
    ) {
        if index == selectors.len() {
            out.push(current.clone());
            return;
        }
        let alias = selectors[index].alias.as_str();
        for fact in &candidates[index] {
            current.insert(alias, fact);
            bind_next(selectors, candidates, index + 1, current, out);
            current.remove(alias);
        }
    }

    if selectors.is_empty() {
        return vec![Bindings::new()];
    }
    let index = FactIndex::new(facts);
    let candidates = selectors
        .iter()
        .map(|selector| index.candidates(selector, facts))
        .collect::<Vec<_>>();
    if candidates.iter().any(Vec::is_empty) {
        return Vec::new();
    }
    let mut out = Vec::new();
    bind_next(selectors, &candidates, 0, &mut Bindings::new(), &mut out);
    out
}

fn selector_matches(selector: &FactSelector, fact: &EventFact) -> bool {
    selector
        .subject
        .as_ref()
        .is_none_or(|value| value == &fact.subject)
        && selector
            .relation
            .as_ref()
            .is_none_or(|value| value == &fact.relation)
        && selector
            .object
            .as_ref()
            .is_none_or(|value| value == &fact.object)
        && selector
            .attributes
            .iter()
            .all(|(key, value)| fact.attributes.get(key) == Some(value))
}

fn predicates_match(predicates: &[Predicate], bindings: &Bindings) -> Result<bool> {
    for predicate in predicates {
        if !predicate_match(predicate, bindings)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn predicate_match(predicate: &Predicate, bindings: &Bindings) -> Result<bool> {
    match predicate {
        Predicate::All { predicates } => predicates_match(predicates, bindings),
        Predicate::Any { predicates } => {
            for predicate in predicates {
                if predicate_match(predicate, bindings)? {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        Predicate::Not { predicate } => Ok(!predicate_match(predicate, bindings)?),
        Predicate::Equal { left, right } => {
            Ok(resolve_value_ref(left, bindings)? == resolve_value_ref(right, bindings)?)
        }
        Predicate::NotEqual { left, right } => {
            Ok(resolve_value_ref(left, bindings)? != resolve_value_ref(right, bindings)?)
        }
        Predicate::ValueEquals { left, value } => {
            Ok(resolve_value_ref(left, bindings)?.as_ref() == value)
        }
        Predicate::ValueNotEquals { left, value } => {
            Ok(resolve_value_ref(left, bindings)?.as_ref() != value)
        }
        Predicate::ValueIn { left, values } => {
            let value = resolve_value_ref(left, bindings)?;
            Ok(values.iter().any(|candidate| candidate == value.as_ref()))
        }
        Predicate::Present { left } => match resolve_value_ref(left, bindings) {
            Ok(value) => Ok(match value.as_ref() {
                Value::Null => false,
                Value::String(text) => !text.trim().is_empty(),
                _ => true,
            }),
            Err(EventEffectError::FactAttributeMissing { .. }) => Ok(false),
            Err(error) => Err(error),
        },
    }
}

fn effect_from_template(
    rule: &EffectRule,
    template: &EffectTemplate,
    bindings: &Bindings,
    rule_set_hash: &str,
) -> Result<EffectRecord> {
    let effect_id = render_effect_id(&template.effect_id, bindings)?;
    if effect_id.is_empty() {
        return Err(EventEffectError::EffectIdEmpty {
            rule_id: rule.rule_id.clone(),
        });
    }
    let mut source_event_ids = bindings
        .values()
        .map(|fact| fact.source_event_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    source_event_ids.sort();
    let mut material = Attributes::new();
    for source in &template.material_merge {
        match value_source(source, bindings)? {
            Value::Object(entries) => material.extend(entries),
            _ => {
                return Err(EventEffectError::EffectMaterialNotObject {
                    rule_id: rule.rule_id.clone(),
                });
            }
        }
    }
    for (key, source) in &template.material {
        material.insert(key.clone(), value_source(source, bindings)?);
    }
    let mut record = EffectRecord {
        effect_id,
        rule_id: rule.rule_id.clone(),
        kind: template.kind.clone(),
        source_event_ids,
        subject: template
            .subject
            .as_ref()
            .map(|source| string_source(source, bindings))
            .transpose()?,
        object: template
            .object
            .as_ref()
            .map(|source| string_source(source, bindings))
            .transpose()?,
        material,
        proof: HashProof {
            canonical_hash: String::new(),
            rule_set_hash: Some(rule_set_hash.to_string()),
        },
    };
    record.proof.canonical_hash = canonical_hash(&record_without_proof(&record)?)?;
    Ok(record)
}

fn record_without_proof(record: &EffectRecord) -> Result<EffectRecordForHash> {
    Ok(EffectRecordForHash {
        effect_id: record.effect_id.clone(),
        rule_id: record.rule_id.clone(),
        kind: record.kind.clone(),
        source_event_ids: record.source_event_ids.clone(),
        subject: record.subject.clone(),
        object: record.object.clone(),
        material: record.material.clone(),
    })
}

#[derive(Debug, Serialize)]
struct EffectRecordForHash {
    effect_id: String,
    rule_id: String,
    kind: String,
    source_event_ids: Vec<String>,
    subject: Option<String>,
    object: Option<String>,
    material: Attributes,
}

fn render_effect_id(parts: &[ValueSource], bindings: &Bindings) -> Result<String> {
    parts
        .iter()
        .map(|part| string_source(part, bindings))
        .collect::<Result<Vec<_>>>()
        .map(|parts| parts.join(":"))
}

fn string_source(source: &ValueSource, bindings: &Bindings) -> Result<String> {
    let value = value_source(source, bindings)?;
    Ok(match value {
        Value::String(value) => value,
        other => serde_json::to_string(&other)
            .map_err(|error| EventEffectError::CanonicalBytesFailed(error.to_string()))?,
    })
}

fn value_source(source: &ValueSource, bindings: &Bindings) -> Result<Value> {
    match source {
        ValueSource::Literal { value } => Ok(value.clone()),
        ValueSource::Field { value_ref } => {
            Ok(resolve_value_ref(value_ref, bindings)?.into_owned())
        }
        ValueSource::Attributes { alias } => Ok(Value::Object(
            bound(alias, bindings)?
                .fact
                .attributes
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        )),
        ValueSource::Event { alias, field } => {
            let indexed = bound(alias, bindings)?;
            let event = || {
                indexed
                    .event
                    .as_ref()
                    .ok_or_else(|| EventEffectError::EventFieldMissing {
                        alias: alias.clone(),
                    })
            };
            Ok(match field {
                EventField::EventId => Value::String(indexed.source_event_id.clone()),
                EventField::Namespace => Value::String(event()?.namespace.clone()),
                EventField::IdempotencyKey => Value::String(event()?.idempotency_key.clone()),
                EventField::OccurredAt => serde_json::to_value(event()?.occurred_at)
                    .map_err(|error| EventEffectError::CanonicalBytesFailed(error.to_string()))?,
            })
        }
    }
}

fn bound<'a>(alias: &str, bindings: &'a Bindings<'_>) -> Result<&'a IndexedFact> {
    bindings
        .get(alias)
        .copied()
        .ok_or_else(|| EventEffectError::FactAliasMissing {
            alias: alias.to_string(),
        })
}

fn resolve_value_ref<'a>(
    value_ref: &ValueRef,
    bindings: &'a Bindings<'_>,
) -> Result<std::borrow::Cow<'a, Value>> {
    let indexed = bound(&value_ref.alias, bindings)?;
    match &value_ref.field {
        FactField::Subject => Ok(std::borrow::Cow::Owned(Value::String(
            indexed.fact.subject.clone(),
        ))),
        FactField::Relation => Ok(std::borrow::Cow::Owned(Value::String(
            indexed.fact.relation.clone(),
        ))),
        FactField::Object => Ok(std::borrow::Cow::Owned(Value::String(
            indexed.fact.object.clone(),
        ))),
        FactField::FactId => Ok(std::borrow::Cow::Owned(Value::String(
            indexed.fact.fact_id.clone(),
        ))),
        FactField::Attribute { key } => indexed
            .fact
            .attributes
            .get(key)
            .map(std::borrow::Cow::Borrowed)
            .ok_or_else(|| EventEffectError::FactAttributeMissing {
                alias: value_ref.alias.clone(),
                key: key.clone(),
            }),
    }
}

fn check_lifecycle_id(
    errors: &mut Vec<LifecycleErrorFact>,
    graph_hash: &str,
    code: &str,
    subject: &str,
    value: &str,
) -> Result<()> {
    if value.trim().is_empty() {
        push_lifecycle_error(
            errors,
            graph_hash,
            code,
            subject,
            "has_required_identifier",
            "",
            Attributes::new(),
        )?;
    }
    Ok(())
}

fn check_node_exists(
    errors: &mut Vec<LifecycleErrorFact>,
    graph_hash: &str,
    node_ids: &BTreeSet<String>,
    subject: &str,
    relation: &str,
    node_id: &str,
) -> Result<()> {
    if node_id.trim().is_empty() || !node_ids.contains(node_id) {
        push_lifecycle_error(
            errors,
            graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_NODE_REF_MISSING",
            subject,
            relation,
            node_id,
            Attributes::new(),
        )?;
    }
    Ok(())
}

fn check_content_ref_exists(
    errors: &mut Vec<LifecycleErrorFact>,
    graph_hash: &str,
    content_ref_ids: &BTreeSet<String>,
    subject: &str,
    relation: &str,
    content_ref_id: &str,
) -> Result<()> {
    if content_ref_id.trim().is_empty() || !content_ref_ids.contains(content_ref_id) {
        push_lifecycle_error(
            errors,
            graph_hash,
            "SIGNED_EVENT_EFFECTS_LIFECYCLE_CONTENT_REF_MISSING",
            subject,
            relation,
            content_ref_id,
            Attributes::new(),
        )?;
    }
    Ok(())
}

fn push_lifecycle_error(
    errors: &mut Vec<LifecycleErrorFact>,
    graph_hash: &str,
    code: &str,
    subject: &str,
    relation: &str,
    object: &str,
    attributes: Attributes,
) -> Result<()> {
    errors.push(lifecycle_error_fact(
        graph_hash, code, subject, relation, object, attributes,
    )?);
    Ok(())
}

fn lifecycle_error_fact(
    graph_hash: &str,
    code: &str,
    subject: &str,
    relation: &str,
    object: &str,
    attributes: Attributes,
) -> Result<LifecycleErrorFact> {
    let identity = LifecycleErrorIdentity {
        graph_hash: graph_hash.to_string(),
        code: code.to_string(),
        subject: subject.to_string(),
        relation: relation.to_string(),
        object: object.to_string(),
        attributes: attributes.clone(),
    };
    let error_id = canonical_hash(&identity)?;
    Ok(LifecycleErrorFact {
        error_id: error_id.clone(),
        code: code.to_string(),
        subject: subject.to_string(),
        relation: relation.to_string(),
        object: object.to_string(),
        attributes,
        proof: HashProof {
            canonical_hash: error_id,
            rule_set_hash: None,
        },
    })
}

#[derive(Debug, Serialize)]
struct LifecycleErrorIdentity {
    graph_hash: String,
    code: String,
    subject: String,
    relation: String,
    object: String,
    attributes: Attributes,
}

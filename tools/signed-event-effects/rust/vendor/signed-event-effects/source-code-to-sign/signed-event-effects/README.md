# signed-event-effects

Pure evaluation for signed generic event facts and signed generic effects.

This source identity is lower than commercial, UI, provider, package-store, and
access-control language. It verifies canonical event bytes, signer authority,
idempotency, supersession, rule predicates, and effect emission without knowing
the social meaning of any effect.

It also defines the generic signed capability-effect lifecycle graph contract:
content-addressed refs, graph nodes, dependency refs, proof descriptors,
projection descriptors, and machine-readable error facts. The contract describes
which generic facts must be true before a projection may be considered
satisfied; product/package/provider meanings stay in caller data.

Lifecycle graph validation also produces a checked projection set. Projections
that declare selectors or predicates are not satisfied by structure alone; they
must be evaluated with matching generic event facts. Runtime callers should
load/adopt that projection set once, then read the maintained projection status
on hot paths. They should not rediscover graph structure or hide global graph
errors behind projection-local status.

## Admission rules

- An event is admitted when its signer is listed in the rule graph's
  `authorities`, the signer is permitted in the event's namespace, and the
  Ed25519 signature matches the event's canonical CBOR bytes.
- The same signed bytes delivered twice count once. The same event id or
  idempotency key with different bytes is refused
  (`SIGNED_EVENT_EFFECTS_EVENT_ID_DUPLICATE`, `..._IDEMPOTENCY_CONFLICT`).
- A supersede takes effect only on an admitted event in the superseding
  event's own namespace. An id that names no admitted event is ignored and is
  not reported. Every event in a supersede cycle (an event naming itself
  included) is inactive. When several events supersede one event,
  `superseded_events` names the least event id, so the answer does not depend
  on input order.
- Selectors are joined over an index of the facts by each exact field a
  selector fixes (subject, relation, object), so the cost follows the facts
  each selector matches.
- Every effect's proof carries `canonical_hash` (the effect's own identity) and
  `rule_set_hash` (BLAKE3 multihash of the rule graph's canonical bytes), so a
  reader knows which rules made it.
- `sign_rule_graph` signs a rule graph's canonical bytes; `verify_rule_graph`
  returns it only when the signature matches the owner public key the caller
  names (`SIGNED_EVENT_EFFECTS_RULE_GRAPH_SIGNATURE_INVALID` otherwise).
- Rule values: a predicate compares fact fields (`subject`, `relation`,
  `object`, `fact_id`, an attribute) with `equal`, `not_equal`,
  `value_equals`, `value_not_equals`, `value_in` (one of a list) or
  `present` (exists, not null, not blank text), combined by `all`, `any`,
  `not`. An effect value comes from a `literal`, a fact `field`, the fact's
  whole `attributes` object, or a field of the carrying `event`
  (`event_id`, `namespace`, `occurred_at`, `idempotency_key`). A template's
  `material_merge` objects are merged into the material in order, then its
  `material` keys are set.
- Every error has a stable code (`EventEffectError::code`), which also begins
  its text.

## Boundary

- Allowed vocabulary: signer, event, fact, rule, predicate, projection, effect,
  lifecycle, capability, dependency, content ref, relation, subject, object,
  namespace, idempotency, supersession, proof.
- Forbidden vocabulary in this primitive: product nouns, provider nouns,
  commercial program nouns, package-set nouns, and UI nouns.
- Consumers translate their domain language into generic event/fact/rule/effect
  data before calling this crate.

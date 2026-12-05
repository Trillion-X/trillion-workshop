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

## Boundary

- Allowed vocabulary: signer, event, fact, rule, predicate, projection, effect,
  lifecycle, capability, dependency, content ref, relation, subject, object,
  namespace, idempotency, supersession, proof.
- Forbidden vocabulary in this primitive: product nouns, provider nouns,
  commercial program nouns, package-set nouns, and UI nouns.
- Consumers translate their domain language into generic event/fact/rule/effect
  data before calling this crate.

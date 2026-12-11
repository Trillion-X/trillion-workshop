# Signed event effects

This is the Rust owner of signed event admission, canonical CBOR identities, Ed25519 verification, idempotency, supersession, effect evaluation, lifecycle verification, the persistent accepted-event log, and the authority HTTP service. It contains the complete original source closure. A deployed program is built from this Workshop tree; it does not read a developer checkout or substitute a JavaScript evaluator.

The source comes from the exact Architect commit `f34437cda96f028e7ea1edee220f31e74b45a5d9`. `moved-from.json` records every original file identity and its destination. The outer `rust/Cargo.toml` is the original service's minimal Docker workspace manifest. The nested vendor workspace retains its own edition and dependency declarations. Authoring and deployment of this restored owner occur here; historical provenance files remain unchanged as evidence of the source that was moved.

## Programs

`sh tools/signed-event-effects/do-work/build-native.sh` builds two programs into `built/native`, using the existing lockfiles and the invoking owner's compiler wrapper, admission and resource controls:

| Program | Built from | Responsibility |
| --- | --- | --- |
| `signed-event-effects` | `rust/vendor/signed-event-effects` (its own workspace: core, crypto, program) | One JSON request on stdin, one JSON answer on stdout. `bytes-to-sign` answers the canonical bytes of an event payload or a rule graph, so any signer (a vault, a hardware key) can sign them; `sign` signs with a seed from a named absolute file or one named environment field; `admit` and `verify` evaluate signed events (whoever signed them) against a rule graph, or against a signed rule graph and the owner public key that must have signed it. Errors are `{ok:false,error:{code,message}}` with a non-zero exit. It reads no clock, socket, store or account; the request is bounded at 1 MiB, the bound of the stdin program it replaces (`signed_commerce.rs:27`). |
| `audit-retained-signed-events` | `rust/Cargo.toml`, package `check-license-online` | Read-only audit of a retained old-client log, kept while such a log exists. |

`read-data/owner-actions-accepted.rules.json` and `read-data/payment-provider-events-accepted.rules.json` are example rule graphs for `admit` and `verify`: the effect rules of the merged `tools/run-a-signed-events-effects-once` (Dec 7 2026), with the same matches and the same flat material, proved effect for effect against its JS targets over 50 events (17 effects). Each file's `rules.authorities` is empty; a caller adds its own signers. Where effects are written and how a subject's effects are listed is the caller's storage, not this tool's. The test `test/signed-event-effects.test.mjs` runs both files through the built program.

`do-work/signed-event-effects.mjs` spawns the program without a shell and carries one bounded JSON request. The seed source (file or environment field name) is fixed when it is bound; no request can name a program or a seed source.

The other original programs (`check-license-online`, `admit-signed-event-effects`, `publish_signed_event_effect_state`, `merge_trial_rule_into_account_bundle`, `emit_issuer_v2_trial_bundle`, `write-protected-runtime-*`, `signed-commerce`, `merge_payment_policy_into_account_bundle`) are no longer built here. Their source stays in `rust/crates` until each part moves to its own owner (plan tasks T6, T19, T20); signed rule graphs replace the publisher's signed bundle.

The original Dockerfile is retained at `rust/crates/check-license-online/Dockerfile`; its build context is `rust`. Its added `verification` stage runs the complete outer and nested Rust test workspaces in the Linux release profile. `checks/original-rust-linux.json` drives both stages through the existing native clean-checkout owner and Docker capability, without changing any host compiler controls.

The source contains all twelve crates required by the service, the original unit/integration tests, the entitlement build contract, and the generated test assets those tests compare.

## Deployment and custody

`build-native.sh` no longer builds the authority service `check-license-online`; a computer row that names it as its program must build it from `rust/Cargo.toml` itself. No separate deployer or mutable program alias is introduced here.

The service's original required settings are `CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX`, `CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX`, `CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD` and `CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON`. The computer-row owner's existing encrypted systemd credential mechanism supplies held values. The event signer uses its original signing-seed file through the service's credential directory. Neither program accepts a newly invented trust root as a restoration shortcut.

The accepted-event log is persistent state, separate from the published lifecycle bundle and fact set. Restore its existing events and established account bindings before changing an existing buyer's authority. An empty log or empty observed fact set is not migration evidence. The original publisher must verify the actual policy and observed readiness facts before activation.

The retained upstream provenance explicitly records a null source-root archive signature. The byte identities in this move prove exact copying; they do not manufacture that absent signature or activate the service. Runtime authority is selected only by the original publisher/signer bindings and verified installed lifecycle state.

## Commerce integration in Rust

The original Rust copy is the baseline. The separate commerce integration adds `commerce_contract`, `commerce_policy`, `commerce_client` and `commerce_access` to that same crate. These are reviewed adaptations required to reconnect the present quote/payment owners and the retained policy. They are not described as unchanged upstream files.

`signed-commerce` is a private server program with bounded JSON input on stdin and JSON receipts on stdout. Its bound configuration names the installed authority, signer and namespace. Exactly one original credential source is required: an absolute seed file, or the name of a field already supplied by the existing server key injector. Rust reads that value internally. JavaScript passes only the field name or file path and never reads, copies or signs with the seed.

The server supplies the existing quote owner's item quotes, the verified payment owner's kept event, and the existing account owner's established opaque subject. The native program creates each quote fact, signs with the original core, calls the original authority and checks its actual acknowledgement. It checks provider-kept quote receipts against current admitted effects before admitting payment facts. Arbitrary provider metadata and raw customer email/name are excluded from the admitted material. An unchanged retry retains the same event identity; a changed price under that identity is refused.

The retained account bundle has six original rules, including its old `quote.reserved` shape. Those rules remain unchanged. `merge_payment_policy_into_account_bundle` reads the person's current canonical paid-access effect-rule rows and adds a separate per-item `checkout.quote_reserved` rule and the corresponding payment rules. It rejects unsupported or conflicting personal rules before changing the bundle. It does not change authorities, namespace grants, the lifecycle readiness graph or observed facts. Its output is unsigned authoring data; the original publisher must verify and sign the resulting bundle with the retained custody bindings.

The native access fold is a faithful port of the current canonical paid-access episode and grant consumers. Its inputs remain the original offer, lifecycle and manual-grant rows. Signed mode reads the account's actual effects from the authority and returns the entitlement result from Rust. The browser and server-side JavaScript keep UI and transport duties; the existing payment-event compatibility path stays separate until its historical records have been migrated and verified.

The existing `GET /effects` response also returns the canonical identities of only the source events of its selected effects. The private client checks that identity and the canonical aggregate of effect proofs against the provider-kept receipt. It never substitutes an effect hash for an event hash, and the extra response field exposes no raw accepted event or unrelated account state. Old effects-only clients continue to read their existing field.

`do-work/native-commerce-client.mjs` only launches the pinned program without a shell and transports bounded JSON. The site's trusted startup uses this binding once. No request can select a program, authority, key source, namespace or account-binding owner. The Docker runtime image includes the native commerce program; copying it into the site image still requires a real loader/library compatibility check against that image. It contains no keys or live lifecycle state.

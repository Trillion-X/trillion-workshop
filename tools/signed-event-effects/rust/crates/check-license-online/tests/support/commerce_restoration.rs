// These checks use the original Rust evaluator, signer, admission handler and
// retained policy. Only test fixture keys replace the retained authority key.
use super::*;
use check_license_online::commerce_client::{AdmitPayment, CommerceClient, CommerceClientConfig, SigningCredential};
use check_license_online::commerce_contract::{self, EstablishedIdentity, ReserveOrder, VerifiedPaymentEvent};
use check_license_online::commerce_policy::merge_payment_policy;
use check_license_online::signed_event_admission::sign_admission_request;
use signed_event_effects::evaluate_signed_event_effects;

fn retained_bundle() -> SignedEventEffectLifecycleBundle {
    serde_json::from_str(include_str!("../fixtures/original-account-access-lifecycle-bundle.json")).unwrap()
}
fn payment_rules() -> serde_json::Value {
    serde_json::from_str(include_str!("../fixtures/payment-events-rules.json")).unwrap()
}
fn fixture_identity() -> EstablishedIdentity {
    EstablishedIdentity { account_id: format!("bitfield-account-{}", "a".repeat(64)),
        email_proof_hash: format!("1f:{}", "b".repeat(64)) }
}
fn commerce_state() -> CheckLicenseOnlineState {
    let mut bundle = retained_bundle();
    bundle.rule_graph.authorities[0].public_key_hex = public_key_hex();
    merge_payment_policy(&mut bundle, &payment_rules(), "commerce").unwrap();
    test_state(bundle.rule_graph)
}
fn order() -> ReserveOrder {
    let quote = |offer: &str, option: &str, initial: &str, recurring: &str| json!({
        "checkoutAttemptId":"basket-1", "checkoutStartedAt":"2026-12-05T12:00:00.000Z",
        "offerId":offer, "priceOptionId":option, "amountDueTodayCents":initial,
        "recurringAmountCents":recurring, "validatedAmountCents":initial, "currency":"usd",
        "cadence": if recurring == "0" { "one_time" } else { "monthly" },
        "paymentMode": if recurring == "0" { "payment" } else { "subscription" },
        "billingMode":"fixed", "accessRefs":[format!("access:{offer}")],
        "customer":{"email":"never-put-this-in-a-public-effect@example.test","name":"Private Customer"}
    });
    serde_json::from_value(json!({ "attemptId":"basket-1", "startedAt":"2026-12-05T12:00:00.000Z",
        "order":{"lines":[
            {"quote":quote("offer:forehand","monthly","25900","24900"),"quantity":1},
            {"quote":quote("offer:lesson","once","2900","0"),"quantity":2}
        ]} })).unwrap()
}
fn payment(event_id: &str, relation: &str, include_once: bool) -> VerifiedPaymentEvent {
    let at = if relation == "payment.confirmed" { "2026-12-05T12:01:00Z" } else { "2027-01-05T12:00:00Z" };
    let line = |offer: &str, option: &str, initial: &str, recurring: &str| EventFact {
        fact_id: format!("{event_id}:{offer}:{option}"), subject: "".into(), relation: relation.into(), object: offer.into(),
        attributes: BTreeMap::from([
            ("provider_event_id".into(), json!(event_id)), ("offer_id".into(), json!(offer)),
            ("price_option_id".into(), json!(option)), ("amount_due_today_cents".into(), json!(initial)),
            ("recurring_amount_cents".into(), json!(recurring)), ("currency".into(), json!("usd")),
            ("payment_status".into(), json!("paid")), ("checkout_attempt_id".into(), json!("basket-1")),
            ("order_episode_ref".into(), json!(format!("subscription-1:{offer}:{option}"))),
            ("provider_object_ref".into(), json!("payment-1")), ("subscription_id".into(), json!("subscription-1")),
            ("customer_email".into(), json!("private@example.test")), ("untrusted_metadata".into(), json!("never admit")),
        ]) };
    let initial = if relation == "subscription.renewed" { "24900" } else { "25900" };
    let mut facts = vec![line("offer:forehand", "monthly", initial, "24900")];
    if include_once { facts.push(line("offer:lesson", "once", "5800", "0")); }
    VerifiedPaymentEvent { event_id: event_id.into(), occurred_at: at.parse().unwrap(), facts, no_item_effect:None }
}

#[test]
fn retained_policy_merge_preserves_authorities_legacy_effects_and_readiness_graph() {
    let mut bundle = retained_bundle();
    bundle.rule_graph.authorities[0].public_key_hex = public_key_hex();
    let before = bundle.clone();
    let legacy = EventPayload { event_id:"old-quote".into(), namespace:"commerce".into(),
        occurred_at:"2026-05-14T12:00:00Z".parse().unwrap(), idempotency_key:"old-quote".into(), supersedes:vec![],
        facts:vec![EventFact { fact_id:"old-quote:fact".into(), subject:"existing-account".into(),
            relation:"quote.reserved".into(), object:"existing-contract".into(), attributes: BTreeMap::from([
                ("checkout_attempt_id".into(),json!("old-attempt")), ("activation_count".into(),json!(1)),
                ("amount_due_today_cents".into(),json!("24900")), ("recurring_amount_cents".into(),json!("24900")),
                ("billing_mode".into(),json!("subscription")), ("canonical_plan_id".into(),json!("existing-plan")),
                ("customer_email_hash".into(),json!(format!("1f:{}","c".repeat(64)))), ("trial_days".into(),json!("0")),
            ]) }] };
    let signed = sign_event_payload(&legacy, "operator", &private_key_hex()).unwrap();
    let old = evaluate_signed_event_effects(&before.rule_graph, &[signed.clone()]).unwrap();
    assert_eq!(old.effects.len(), 2);
    let report = merge_payment_policy(&mut bundle, &payment_rules(), "commerce").unwrap();
    assert_eq!(report.added_rule_ids.len(), 5);
    assert_eq!(bundle.rule_graph.authorities, before.rule_graph.authorities);
    assert_eq!(bundle.rule_graph.reject, before.rule_graph.reject);
    assert_eq!(serde_json::to_value(&bundle.lifecycle_graph).unwrap(), serde_json::to_value(&before.lifecycle_graph).unwrap());
    assert_eq!(bundle.rule_graph.emit[..before.rule_graph.emit.len()], before.rule_graph.emit);
    // The merged rule graph is a different rule set, so each effect names its hash;
    // every other byte of the legacy evaluation stays identical.
    let mut merged = evaluate_signed_event_effects(&bundle.rule_graph, &[signed]).unwrap();
    let merged_hash = signed_event_effects::canonical_hash(&bundle.rule_graph).unwrap();
    assert!(merged.effects.iter().all(|effect| effect.proof.rule_set_hash.as_deref() == Some(merged_hash.as_str())));
    let mut old = old;
    for effect in merged.effects.iter_mut().chain(old.effects.iter_mut()) { effect.proof.rule_set_hash = None; }
    assert_eq!(merged, old);
    assert!(merge_payment_policy(&mut bundle, &payment_rules(), "commerce").unwrap().added_rule_ids.is_empty());
}

#[test]
fn unreviewed_personal_rule_refuses_without_changing_bundle() {
    let mut bundle = retained_bundle();
    let before = serde_json::to_value(&bundle).unwrap();
    let mut rules = payment_rules();
    rules["effect_rules"][3]["required_attributes"] = json!(["customer_email"]);
    assert!(merge_payment_policy(&mut bundle, &rules, "commerce").is_err());
    assert_eq!(serde_json::to_value(&bundle).unwrap(), before);
    rules = payment_rules();
    rules["effect_rules"][0]["material"]["constants"] = json!({"amount_due_today_cents":"1"});
    assert!(merge_payment_policy(&mut bundle, &rules, "commerce").is_err());
    assert_eq!(serde_json::to_value(&bundle).unwrap(), before);
    rules["effect_rules"][0]["material"]["constants"] = json!({"customer":{"email":"private@example.test"}});
    assert!(merge_payment_policy(&mut bundle, &rules, "commerce").is_err());
    assert_eq!(serde_json::to_value(&bundle).unwrap(), before);
}

#[tokio::test]
async fn basket_quote_is_admitted_once_and_changed_price_refuses() {
    let state = commerce_state();
    let input = order();
    let payload = commerce_contract::quote_payload(&input, "commerce").unwrap();
    assert!(!serde_json::to_string(&payload).unwrap().contains("Private Customer"));
    assert!(!serde_json::to_string(&payload).unwrap().contains("@example.test"));
    assert_eq!(payload.facts[0].attributes["order_amount_due_today_cents"], json!("31700"));
    let request = sign_admission_request(&payload, "operator", &private_key_hex()).unwrap();
    let (_, Json(first)) = admit_signed_events(State(state.clone()), Json(request.clone())).await.unwrap();
    let receipt = commerce_contract::quote_receipt(&payload, &first.evaluation).unwrap();
    assert_eq!(commerce_contract::authenticate_reservation(&receipt, &first.evaluation.effects).unwrap().len(), 2);
    let (_, Json(retry)) = admit_signed_events(State(state.clone()), Json(request)).await.unwrap();
    assert!(retry.receipts.is_empty());
    assert_eq!(receipt.effects_hash, commerce_contract::quote_receipt(&payload, &retry.evaluation).unwrap().effects_hash);
    let mut changed = input;
    changed.order.lines[0].quote.amount_due_today_cents = "26000".into();
    let changed = commerce_contract::quote_payload(&changed, "commerce").unwrap();
    let (_, Json(error)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&changed, "operator", &private_key_hex()).unwrap())).await.unwrap_err();
    assert!(error.error.message.contains("event_id already exists with different payload"));
    assert_eq!(state.signed_event_effect_store.load_signed_events().unwrap().len(), 1);
}

#[tokio::test]
async fn verified_purchase_renewal_cancellation_and_refund_keep_every_item_and_strip_pii() {
    let state = commerce_state();
    let quote = commerce_contract::quote_payload(&order(), "commerce").unwrap();
    let (_, Json(accepted)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&quote, "operator", &private_key_hex()).unwrap())).await.unwrap();
    let receipt = commerce_contract::quote_receipt(&quote, &accepted.evaluation).unwrap();
    for (id, relation, two_items) in [
        ("evt-paid", "payment.confirmed", true), ("evt-renewed", "subscription.renewed", false),
        ("evt-ended", "subscription.ended", false), ("evt-refunded", "payment.refunded", true),
    ] {
        let event = payment(id, relation, two_items);
        let payload = commerce_contract::payment_payload(&event, &receipt, &accepted.evaluation.effects,
            &fixture_identity(), "commerce").unwrap();
        let serialized = serde_json::to_string(&payload).unwrap();
        assert!(!serialized.contains("private@example.test"));
        assert!(!serialized.contains("untrusted_metadata"));
        let (_, Json(admission)) = admit_signed_events(State(state.clone()),
            Json(sign_admission_request(&payload, "operator", &private_key_hex()).unwrap())).await.unwrap();
        commerce_contract::verify_payment_projection(&payload, &admission.evaluation).unwrap();
        assert_eq!(admission.evaluation.effects.iter().filter(|effect| effect.source_event_ids.contains(&id.into())).count(), event.facts.len());
    }
    let mut partial = payment("evt-partial-refund", "payment.refunded", false);
    partial.facts.clear();
    assert!(commerce_contract::payment_payload(&partial, &receipt, &accepted.evaluation.effects,
        &fixture_identity(), "commerce").is_err());
    partial.no_item_effect = Some(commerce_contract::NoItemEffect::UnallocatedPartialRefund);
    let payload = commerce_contract::payment_payload(&partial, &receipt, &accepted.evaluation.effects,
        &fixture_identity(), "commerce").unwrap();
    let (_, Json(admission)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&payload, "operator", &private_key_hex()).unwrap())).await.unwrap();
    commerce_contract::verify_payment_projection(&payload, &admission.evaluation).unwrap();
    assert!(admission.evaluation.effects.iter().all(|effect| !effect.source_event_ids.contains(&partial.event_id)));
    assert_eq!(state.signed_event_effect_store.load_signed_events().unwrap().len(), 6);
}

#[tokio::test]
async fn changed_item_terms_subject_or_effect_proof_refuse_before_payment_admission() {
    let state = commerce_state();
    let mut input = order();
    input.identity = Some(fixture_identity());
    let quote = commerce_contract::quote_payload(&input, "commerce").unwrap();
    let (_, Json(accepted)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&quote, "operator", &private_key_hex()).unwrap())).await.unwrap();
    let receipt = commerce_contract::quote_receipt(&quote, &accepted.evaluation).unwrap();
    let mut event = payment("evt-paid", "payment.confirmed", true);
    event.facts[0].attributes.insert("amount_due_today_cents".into(), json!("1"));
    assert!(commerce_contract::payment_payload(&event, &receipt, &accepted.evaluation.effects,
        &fixture_identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut different_offer = payment("evt-paid", "payment.confirmed", true);
    different_offer.facts[0].attributes.insert("offer_id".into(), json!("offer:unquoted-premium"));
    assert!(commerce_contract::payment_payload(&different_offer, &receipt, &accepted.evaluation.effects,
        &fixture_identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut different_attempt = payment("evt-paid", "payment.confirmed", true);
    different_attempt.facts[0].attributes.insert("checkout_attempt_id".into(), json!("different-attempt"));
    assert!(commerce_contract::payment_payload(&different_attempt, &receipt, &accepted.evaluation.effects,
        &fixture_identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut wrong = fixture_identity();
    wrong.account_id = format!("bitfield-account-{}", "d".repeat(64));
    assert!(commerce_contract::payment_payload(&payment("evt-paid", "payment.confirmed", true), &receipt,
        &accepted.evaluation.effects, &wrong, "commerce").is_err());
    let mut corrupt = receipt.clone();
    corrupt.effects_hash = format!("1f:{}", "e".repeat(64));
    assert!(commerce_contract::authenticate_reservation(&corrupt, &accepted.evaluation.effects).is_err());
    assert_eq!(state.signed_event_effect_store.load_signed_events().unwrap().len(), 1);
}

#[tokio::test]
async fn rust_client_uses_actual_original_http_admission_and_effect_read() {
    use axum::{routing::{get, post}, Router};
    use std::io::Write;
    let state = commerce_state();
    let app = Router::new().route("/signed-events", post(admit_signed_events))
        .route("/effects", get(list_effects)).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let mut key = tempfile::NamedTempFile::new().unwrap();
    key.write_all(private_key_hex().as_bytes()).unwrap();
    let client = CommerceClient::new(CommerceClientConfig { authority_url:format!("http://{addr}"),
        signer_id:"operator".into(), namespace:"commerce".into(), credential:SigningCredential::File(key.path().into()), timeout_ms:5000 }).unwrap();
    let receipt = client.reserve_order(&order()).await.unwrap();
    assert_eq!(client.authenticate_reservation(&receipt).await.unwrap().effects.len(), 2);
    let mut wrong_event_identity = receipt.clone();
    wrong_event_identity.policy_hash = format!("1f:{}", "f".repeat(64));
    assert!(client.authenticate_reservation(&wrong_event_identity).await.unwrap_err().to_string().contains("quote_changed"));
    client.admit_verified_payment(&AdmitPayment { event:payment("evt-http", "payment.confirmed", true),
        receipt:receipt.clone(), identity:fixture_identity(), related_payments:vec![] }).await.unwrap();
    let effects = client.read_effects(&fixture_identity()).await.unwrap().effects;
    assert_eq!(effects.len(), 2);
    assert!(effects.iter().all(|effect| effect.subject.as_deref() == Some(fixture_identity().account_id.as_str())));
    let (_, Json(scoped)) = list_effects(State(state), Query(EffectQuery {
        subject:Some(fixture_identity().account_id), kind:None, object:None,
    })).await.unwrap();
    assert_eq!(scoped.event_hashes.keys().map(String::as_str).collect::<Vec<_>>(), vec!["evt-http"]);
    let access: check_license_online::commerce_access::AccessInput = serde_json::from_value(json!({
        "lifecycle":payment_rules()["lifecycle"], "nowMs":1796472120000i64,
        "offers":[
            {"id":"offer:forehand","access_refs":["access:forehand"],"price_options":[
                {"id":"monthly","amount_cents":24900,"payment_timing":"monthly"}]},
            {"id":"offer:lesson","access_refs":["access:lesson"],"price_options":[
                {"id":"once","amount_cents":2900,"payment_timing":"one_time"}]}
        ]
    })).unwrap();
    let held = client.held_access(&fixture_identity(), access.clone()).await.unwrap();
    assert_eq!(held["held_access_refs"], json!(["access:forehand", "access:lesson"]));
    client.admit_verified_payment(&AdmitPayment { event:payment("evt-http-ended", "subscription.ended", false),
        receipt:receipt.clone(), identity:fixture_identity(), related_payments:vec![] }).await.unwrap();
    let held = client.held_access(&fixture_identity(), access.clone()).await.unwrap();
    assert_eq!(held["held_access_refs"], json!(["access:lesson"]));
    client.admit_verified_payment(&AdmitPayment { event:payment("evt-http-refund", "payment.refunded", true),
        receipt, identity:fixture_identity(), related_payments:vec![] }).await.unwrap();
    let held = client.held_access(&fixture_identity(), access).await.unwrap();
    assert_eq!(held["held_access_refs"], json!([]));
    server.abort();
}

#[tokio::test]
async fn private_native_admission_does_not_forward_a_signed_post_after_redirect() {
    use axum::{routing::post, Router, response::Redirect};
    use std::{io::Write, sync::atomic::{AtomicUsize, Ordering}};
    let forwarded = Arc::new(AtomicUsize::new(0));
    let counter = forwarded.clone();
    let app = Router::new().route("/signed-events", post(|| async { Redirect::temporary("/unexpected") }))
        .route("/unexpected", post(move || { let counter = counter.clone(); async move {
            counter.fetch_add(1, Ordering::SeqCst); "unexpected"
        } }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let mut key = tempfile::NamedTempFile::new().unwrap();
    key.write_all(private_key_hex().as_bytes()).unwrap();
    let client = CommerceClient::new(CommerceClientConfig { authority_url:format!("http://{addr}"),
        signer_id:"operator".into(), namespace:"commerce".into(), credential:SigningCredential::File(key.path().into()), timeout_ms:5000 }).unwrap();
    assert!(client.reserve_order(&order()).await.unwrap_err().to_string().contains("status=307"));
    assert_eq!(forwarded.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn invoice_first_checkout_enrichment_keeps_one_immutable_native_payment() {
    let state = commerce_state();
    let mut input = order();
    for line in &mut input.order.lines { line.quote.unit_count = Some(1); }
    let quote = commerce_contract::quote_payload(&input, "commerce").unwrap();
    let (_, Json(reserved)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&quote, "operator", &private_key_hex()).unwrap())).await.unwrap();
    let receipt = commerce_contract::quote_receipt(&quote, &reserved.evaluation).unwrap();
    let mut invoice = payment("same-canonical-payment", "payment.confirmed", true);
    for fact in &mut invoice.facts { fact.attributes.insert("provider_object_ref".into(), json!("pi_original")); }
    let first = commerce_contract::payment_payload(&invoice, &receipt, &reserved.evaluation.effects,
        &fixture_identity(), "commerce").unwrap();
    let (_, Json(admitted)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&first, "operator", &private_key_hex()).unwrap())).await.unwrap();
    commerce_contract::verify_payment_projection(&first, &admitted.evaluation).unwrap();
    let mut enriched = invoice;
    for fact in &mut enriched.facts {
        fact.attributes.insert("completion_ref".into(), json!("cs_arrived_later"));
        fact.attributes.insert("payment_intent_ref".into(), json!("pi_original"));
        fact.attributes.insert("billing_mode".into(), json!("fixed"));
        fact.attributes.insert("unit_count".into(), json!(1));
        fact.attributes.insert("validated_amount_cents".into(), fact.attributes["amount_due_today_cents"].clone());
    }
    let second = commerce_contract::payment_payload(&enriched, &receipt, &reserved.evaluation.effects,
        &fixture_identity(), "commerce").unwrap();
    assert_eq!(first, second);
    let (_, Json(retry)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&second, "operator", &private_key_hex()).unwrap())).await.unwrap();
    assert!(retry.receipts.is_empty());
    assert_eq!(state.signed_event_effect_store.load_signed_events().unwrap().len(), 2);
}

#[tokio::test]
async fn single_guest_terminal_events_bind_the_sole_quote_to_the_verified_paid_episode() {
    let state = commerce_state();
    let mut input = order();
    input.order.lines.truncate(1);
    let quote = commerce_contract::quote_payload(&input, "commerce").unwrap();
    let (_, Json(reserved)) = admit_signed_events(State(state.clone()),
        Json(sign_admission_request(&quote, "operator", &private_key_hex()).unwrap())).await.unwrap();
    let receipt = commerce_contract::quote_receipt(&quote, &reserved.evaluation).unwrap();
    let mut paid = payment("single-paid", "payment.confirmed", false);
    paid.facts[0].attributes.remove("order_episode_ref");
    paid.facts[0].attributes.insert("provider_object_ref".into(), json!("pi_single"));
    paid.facts[0].attributes.insert("payment_intent_ref".into(), json!("pi_single"));
    let payload = commerce_contract::payment_payload(&paid, &receipt, &reserved.evaluation.effects,
        &fixture_identity(), "commerce").unwrap();
    admit_signed_events(State(state.clone()), Json(sign_admission_request(&payload, "operator", &private_key_hex()).unwrap())).await.unwrap();
    for (id, relation, attributes) in [
        ("single-ended", "subscription.ended", json!({"provider_event_id":"evt_end","provider_object_ref":"subscription-1","subscription_id":"subscription-1"})),
        ("single-refunded", "payment.refunded", json!({"provider_event_id":"evt_refund","provider_object_ref":"ch_single","payment_intent_ref":"pi_single","amount_due_today_cents":"25900","currency":"usd","full_reversal":true})),
    ] {
        let event = VerifiedPaymentEvent { event_id:id.into(), occurred_at:"2027-01-06T12:00:00Z".parse().unwrap(),
            no_item_effect:None, facts:vec![EventFact { fact_id:id.into(), relation:relation.into(), subject:"".into(), object:"".into(),
                attributes:serde_json::from_value(attributes).unwrap() }] };
        assert!(commerce_contract::payment_payload(&event, &receipt, &reserved.evaluation.effects,
            &fixture_identity(), "commerce").is_err());
        let payload = commerce_contract::payment_payload_with_related(&event, &receipt, &reserved.evaluation.effects,
            &fixture_identity(), "commerce", &[paid.clone()]).unwrap();
        assert_eq!(payload.facts[0].object, "offer:forehand");
        assert_eq!(payload.facts[0].attributes["price_option_id"], json!("monthly"));
        assert_eq!(payload.facts[0].attributes["subscription_id"], json!("subscription-1"));
        if relation == "subscription.ended" {
            let mut older_invoice = paid.clone();
            older_invoice.event_id = "older-invoice".into();
            older_invoice.facts[0].attributes.insert("provider_object_ref".into(), json!("pi_older"));
            older_invoice.facts[0].attributes.insert("payment_intent_ref".into(), json!("pi_older"));
            for related in [vec![paid.clone(), older_invoice.clone()], vec![older_invoice, paid.clone()]] {
                assert_eq!(payload, commerce_contract::payment_payload_with_related(&event, &receipt,
                    &reserved.evaluation.effects, &fixture_identity(), "commerce", &related).unwrap());
            }
            assert_eq!(payload.facts[0].attributes["payment_intent_ref"], serde_json::Value::Null);
        }
        let (_, Json(admitted)) = admit_signed_events(State(state.clone()),
            Json(sign_admission_request(&payload, "operator", &private_key_hex()).unwrap())).await.unwrap();
        commerce_contract::verify_payment_projection(&payload, &admitted.evaluation).unwrap();
    }
}

//! The commerce contract's behaviours, moved from check-license-online
//! tests/support/commerce_restoration.rs. There the admitter was the signed-event
//! HTTP authority; this contract is blind to signing, so `admit` below plays an
//! honest admitter (one effect per fact, material = the fact's attributes, each
//! with its content identity) and the tests change what it answers to prove
//! every check refuses a dishonest one.
use std::collections::BTreeMap;

use paid_access::contract::{self, Admission, CommerceTerms, ContentProof, EstablishedIdentity, EventFact,
    EventPayload, NoItemEffect, ProvenEffect, ReserveOrder, VerifiedPaymentEvent};
use paid_access::effect::Effect;
use paid_access::fold::{held_access, AccessRequest};
use serde_json::{json, Value};

fn take_payments() -> Value {
    serde_json::from_str(include_str!("../../read-data/take-payments-events.json")).unwrap()
}
fn terms() -> CommerceTerms { serde_json::from_value(take_payments()["commerce_terms"].clone()).unwrap() }
fn lifecycle() -> Value { take_payments()["lifecycle"].clone() }

/// One effect per fact, as the take-payments rule set projects them.
fn admit(terms: &CommerceTerms, payload: &EventPayload) -> Admission {
    let effects = payload.facts.iter().map(|fact| {
        let quote = fact.relation == terms.quote_relation;
        let mut material = fact.attributes.clone().into_iter().collect::<serde_json::Map<_, _>>();
        if quote { material.insert("status".into(), json!("reserved")); }
        let effect = Effect {
            effect_id: if quote { format!("{}:{}", terms.quote_effect_kind, fact.attributes["quote_item_key"].as_str().unwrap()) }
                else { format!("{}:{}:{}", fact.relation, payload.event_id, fact.fact_id) },
            kind: if quote { terms.quote_effect_kind.clone() } else { fact.relation.clone() },
            subject: Some(fact.subject.clone()), object: Some(fact.object.clone()), material,
            source_event_ids: vec![payload.event_id.clone()],
        };
        let proof = ContentProof { canonical_hash: contract::content_identity(&effect).unwrap() };
        ProvenEffect { effect, proof }
    }).collect();
    Admission { event_hashes: BTreeMap::from([(payload.event_id.clone(), contract::content_identity(payload).unwrap())]), effects }
}

fn identity() -> EstablishedIdentity {
    EstablishedIdentity { account_id: format!("bitfield-account-{}", "a".repeat(64)), email_proof_hash: format!("1f:{}", "b".repeat(64)) }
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
    VerifiedPaymentEvent { event_id: event_id.into(), occurred_at: at.parse().unwrap(), facts, no_item_effect: None }
}
fn reserved(terms: &CommerceTerms, input: &ReserveOrder) -> (EventPayload, Admission, contract::QuoteReceipt) {
    let quote = contract::quote_payload(terms, input, "commerce").unwrap();
    let admission = admit(terms, &quote);
    let receipt = contract::quote_receipt(terms, &quote, &admission).unwrap();
    (quote, admission, receipt)
}

#[test]
fn content_identity_is_the_signed_event_cores_canonical_hash() {
    // Pinned from signed-event-effects canonical_hash (the core as committed before T3) on the same values.
    let payload = EventPayload { event_id: "quote-reserved-a".into(), namespace: "commerce".into(),
        occurred_at: "2026-12-05T12:00:00Z".parse().unwrap(), idempotency_key: "quote-reserved-a".into(), supersedes: vec![],
        facts: vec![EventFact { fact_id: "f1".into(), subject: "s".into(), relation: "r".into(), object: "o".into(),
            attributes: BTreeMap::from([("amount".into(), json!("100")), ("n".into(), json!(3)), ("z".into(), json!(null)), ("l".into(), json!(["a", 1]))]) }] };
    assert_eq!(contract::content_identity(&payload).unwrap(), "1f:76cbb666cc5c50d2abb8419c73e4b368520ca62ea5f4b3cd0332b5550bee4bf8");
    let (a, h, b, g) = ("a".to_string(), "1f:00".to_string(), "b".to_string(), "1f:11".to_string());
    assert_eq!(contract::content_identity(&vec![(&a, &h), (&b, &g)]).unwrap(), "1f:f70583ceacfabeab0e8c6d35924edec7d30f9f286823ae6c2061cf84b8acab52");
}

#[test]
fn quote_totals_are_whole_cents_and_carry_no_customer_words() {
    let terms = terms();
    let payload = contract::quote_payload(&terms, &order(), "commerce").unwrap();
    let text = serde_json::to_string(&payload).unwrap();
    assert!(!text.contains("Private Customer") && !text.contains("@example.test"));
    assert_eq!(payload.facts[0].attributes["order_amount_due_today_cents"], json!("31700"));
    assert_eq!(payload.facts[1].attributes["amount_due_today_cents"], json!("5800"));
    assert_eq!(payload.facts[0].relation, terms.quote_relation);
    assert_eq!(payload.event_id, "quote-reserved-basket-1");
}

#[test]
fn quote_money_that_is_not_whole_cents_or_overflows_is_refused() {
    let terms = terms();
    for amount in ["25.90", "-1", "", "1e3"] {
        let mut input = order();
        input.order.lines[0].quote.amount_due_today_cents = amount.into();
        assert!(contract::quote_payload(&terms, &input, "commerce").unwrap_err().to_string().contains("integer-cent"), "{amount}");
    }
    let mut input = order();
    input.order.lines[1].quote.amount_due_today_cents = u128::MAX.to_string();
    assert!(contract::quote_payload(&terms, &input, "commerce").unwrap_err().to_string().contains("exceeds the integer-cent bound"));
    let mut input = order();
    for line in &mut input.order.lines {
        line.quote.amount_due_today_cents = (u128::MAX / 2 + 1).to_string();
        line.quantity = 1;
    }
    assert!(contract::quote_payload(&terms, &input, "commerce").unwrap_err().to_string().contains("overflows"));
}

#[test]
fn a_changed_price_under_the_same_quote_has_a_different_identity() {
    let terms = terms();
    let first = contract::quote_payload(&terms, &order(), "commerce").unwrap();
    let mut changed = order();
    changed.order.lines[0].quote.amount_due_today_cents = "26000".into();
    let second = contract::quote_payload(&terms, &changed, "commerce").unwrap();
    assert_eq!(first.idempotency_key, second.idempotency_key);
    assert_ne!(contract::content_identity(&first).unwrap(), contract::content_identity(&second).unwrap());
    assert_eq!(contract::content_identity(&first).unwrap(), contract::content_identity(&contract::quote_payload(&terms, &order(), "commerce").unwrap()).unwrap());
}

#[test]
fn the_quote_receipt_is_bound_to_the_admitted_effect_proofs() {
    let terms = terms();
    let (quote, admission, receipt) = reserved(&terms, &order());
    assert_eq!(contract::authenticate_reservation(&terms, &receipt, &admission.effects).unwrap().len(), 2);
    let mut corrupt = receipt.clone();
    corrupt.effects_hash = format!("1f:{}", "e".repeat(64));
    assert!(contract::authenticate_reservation(&terms, &corrupt, &admission.effects).is_err());
    let mut other_proof = admission.clone();
    other_proof.effects[0].proof.canonical_hash = format!("1f:{}", "c".repeat(64));
    assert!(contract::authenticate_reservation(&terms, &receipt, &other_proof.effects).unwrap_err().to_string().contains("quote_changed"));
    let mut dropped_term = admission.clone();
    dropped_term.effects[0].effect.material.insert("amount_due_today_cents".into(), json!("1"));
    assert!(contract::quote_receipt(&terms, &quote, &dropped_term).unwrap_err().to_string().contains("quote_changed"));
    let mut unacknowledged = admission.clone();
    unacknowledged.event_hashes.insert(quote.event_id.clone(), format!("1f:{}", "f".repeat(64)));
    assert!(contract::quote_receipt(&terms, &quote, &unacknowledged).is_err());
    let mut wrong_event = receipt.clone();
    wrong_event.quote_reservation_id = "quote-reserved-other".into();
    assert!(contract::authenticate_reservation(&terms, &wrong_event, &admission.effects).is_err());
}

#[test]
fn purchase_renewal_cancellation_and_refund_keep_every_item_and_strip_customer_words() {
    let terms = terms();
    let (_, quote, receipt) = reserved(&terms, &order());
    for (id, relation, two_items) in [
        ("evt-paid", "payment.confirmed", true), ("evt-renewed", "subscription.renewed", false),
        ("evt-ended", "subscription.ended", false), ("evt-refunded", "payment.refunded", true),
    ] {
        let event = payment(id, relation, two_items);
        let payload = contract::payment_payload(&terms, &event, &receipt, &quote.effects, &identity(), "commerce").unwrap();
        let text = serde_json::to_string(&payload).unwrap();
        assert!(!text.contains("private@example.test") && !text.contains("untrusted_metadata"));
        let admission = admit(&terms, &payload);
        contract::verify_payment_projection(&terms, &payload, &admission).unwrap();
        assert_eq!(admission.effects.len(), event.facts.len());
    }
}

#[test]
fn an_unallocated_partial_refund_gives_no_item_effect() {
    let terms = terms();
    let (_, quote, receipt) = reserved(&terms, &order());
    let mut partial = payment("evt-partial-refund", "payment.refunded", false);
    partial.facts.clear();
    assert!(contract::payment_payload(&terms, &partial, &receipt, &quote.effects, &identity(), "commerce").is_err());
    partial.no_item_effect = Some(NoItemEffect::UnallocatedPartialRefund);
    let payload = contract::payment_payload(&terms, &partial, &receipt, &quote.effects, &identity(), "commerce").unwrap();
    assert!(payload.facts.is_empty());
    contract::verify_payment_projection(&terms, &payload, &admit(&terms, &payload)).unwrap();
    let mut both = payment("evt-both", "payment.refunded", false);
    both.no_item_effect = Some(NoItemEffect::UnallocatedPartialRefund);
    assert!(contract::payment_payload(&terms, &both, &receipt, &quote.effects, &identity(), "commerce").is_err());
}

#[test]
fn changed_item_terms_subject_or_attempt_refuse_before_payment() {
    let terms = terms();
    let mut input = order();
    input.identity = Some(identity());
    let (_, quote, receipt) = reserved(&terms, &input);
    let mut event = payment("evt-paid", "payment.confirmed", true);
    event.facts[0].attributes.insert("amount_due_today_cents".into(), json!("1"));
    assert!(contract::payment_payload(&terms, &event, &receipt, &quote.effects, &identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut different_offer = payment("evt-paid", "payment.confirmed", true);
    different_offer.facts[0].attributes.insert("offer_id".into(), json!("offer:unquoted-premium"));
    assert!(contract::payment_payload(&terms, &different_offer, &receipt, &quote.effects, &identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut different_attempt = payment("evt-paid", "payment.confirmed", true);
    different_attempt.facts[0].attributes.insert("checkout_attempt_id".into(), json!("different-attempt"));
    assert!(contract::payment_payload(&terms, &different_attempt, &receipt, &quote.effects, &identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut different_quantity = payment("evt-paid", "payment.confirmed", true);
    different_quantity.facts[1].attributes.insert("quantity".into(), json!(3));
    assert!(contract::payment_payload(&terms, &different_quantity, &receipt, &quote.effects, &identity(), "commerce").unwrap_err().to_string().contains("quote_changed"));
    let mut wrong = identity();
    wrong.account_id = format!("bitfield-account-{}", "d".repeat(64));
    assert!(contract::payment_payload(&terms, &payment("evt-paid", "payment.confirmed", true), &receipt, &quote.effects, &wrong, "commerce").is_err());
}

#[test]
fn the_account_id_prefix_is_read_from_the_terms() {
    let mut terms = terms();
    let other = EstablishedIdentity { account_id: format!("member-{}", "a".repeat(64)), email_proof_hash: format!("1f:{}", "b".repeat(64)) };
    assert!(contract::validate_identity(&terms, &other).is_err());
    terms.account_id_prefix = "member-".into();
    contract::validate_identity(&terms, &other).unwrap();
    assert!(contract::validate_identity(&terms, &identity()).is_err());
}

#[test]
fn quote_terms_override_provider_enrichment_and_the_payment_intent_prefix_is_data() {
    let mut terms = terms();
    let mut input = order();
    for line in &mut input.order.lines { line.quote.unit_count = Some(1); }
    let (_, quote, receipt) = reserved(&terms, &input);
    let mut invoice = payment("same-canonical-payment", "payment.confirmed", true);
    for fact in &mut invoice.facts { fact.attributes.insert("provider_object_ref".into(), json!("pi_original")); }
    let first = contract::payment_payload(&terms, &invoice, &receipt, &quote.effects, &identity(), "commerce").unwrap();
    assert_eq!(first.facts[0].attributes["payment_intent_ref"], json!("pi_original"));
    let mut enriched = invoice.clone();
    for fact in &mut enriched.facts {
        fact.attributes.insert("completion_ref".into(), json!("cs_arrived_later"));
        fact.attributes.insert("payment_intent_ref".into(), json!("pi_original"));
        fact.attributes.insert("billing_mode".into(), json!("fixed"));
        fact.attributes.insert("unit_count".into(), json!(1));
        fact.attributes.insert("validated_amount_cents".into(), fact.attributes["amount_due_today_cents"].clone());
    }
    assert_eq!(first, contract::payment_payload(&terms, &enriched, &receipt, &quote.effects, &identity(), "commerce").unwrap());
    terms.payment_intent_prefixes = Vec::new();
    let unnamed = contract::payment_payload(&terms, &invoice, &receipt, &quote.effects, &identity(), "commerce").unwrap();
    assert_eq!(unnamed.facts[0].attributes["payment_intent_ref"], Value::Null);
}

#[test]
fn single_guest_terminal_events_bind_the_sole_quote_to_the_verified_paid_episode() {
    let terms = terms();
    let mut input = order();
    input.order.lines.truncate(1);
    let (_, reserved_quote, receipt) = reserved(&terms, &input);
    let effects = &reserved_quote.effects;
    let mut paid = payment("single-paid", "payment.confirmed", false);
    paid.facts[0].attributes.remove("order_episode_ref");
    paid.facts[0].attributes.insert("provider_object_ref".into(), json!("pi_single"));
    paid.facts[0].attributes.insert("payment_intent_ref".into(), json!("pi_single"));
    contract::payment_payload(&terms, &paid, &receipt, effects, &identity(), "commerce").unwrap();
    for (id, relation, attributes) in [
        ("single-ended", "subscription.ended", json!({"provider_event_id":"evt_end","provider_object_ref":"subscription-1","subscription_id":"subscription-1"})),
        ("single-refunded", "payment.refunded", json!({"provider_event_id":"evt_refund","provider_object_ref":"ch_single","payment_intent_ref":"pi_single","amount_due_today_cents":"25900","currency":"usd","full_reversal":true})),
    ] {
        let event = VerifiedPaymentEvent { event_id: id.into(), occurred_at: "2027-01-06T12:00:00Z".parse().unwrap(),
            no_item_effect: None, facts: vec![EventFact { fact_id: id.into(), relation: relation.into(), subject: "".into(), object: "".into(),
                attributes: serde_json::from_value(attributes).unwrap() }] };
        assert!(contract::payment_payload(&terms, &event, &receipt, effects, &identity(), "commerce").is_err());
        let payload = contract::payment_payload_with_related(&terms, &event, &receipt, effects, &identity(), "commerce", &[paid.clone()]).unwrap();
        assert_eq!(payload.facts[0].object, "offer:forehand");
        assert_eq!(payload.facts[0].attributes["price_option_id"], json!("monthly"));
        assert_eq!(payload.facts[0].attributes["subscription_id"], json!("subscription-1"));
        if relation == "subscription.ended" {
            let mut older_invoice = paid.clone();
            older_invoice.event_id = "older-invoice".into();
            older_invoice.facts[0].attributes.insert("provider_object_ref".into(), json!("pi_older"));
            older_invoice.facts[0].attributes.insert("payment_intent_ref".into(), json!("pi_older"));
            for related in [vec![paid.clone(), older_invoice.clone()], vec![older_invoice, paid.clone()]] {
                assert_eq!(payload, contract::payment_payload_with_related(&terms, &event, &receipt, effects, &identity(), "commerce", &related).unwrap());
            }
            assert_eq!(payload.facts[0].attributes["payment_intent_ref"], Value::Null);
        }
        contract::verify_payment_projection(&terms, &payload, &admit(&terms, &payload)).unwrap();
    }
}

#[test]
fn a_projection_that_drops_or_changes_a_payment_item_is_refused() {
    let terms = terms();
    let (_, quote, receipt) = reserved(&terms, &order());
    let payload = contract::payment_payload(&terms, &payment("evt-paid", "payment.confirmed", true), &receipt, &quote.effects, &identity(), "commerce").unwrap();
    let honest = admit(&terms, &payload);
    let mut dropped = honest.clone();
    dropped.effects.pop();
    assert!(contract::verify_payment_projection(&terms, &payload, &dropped).is_err());
    let mut changed = honest.clone();
    changed.effects[0].effect.material.insert("amount_due_today_cents".into(), json!("1"));
    assert!(contract::verify_payment_projection(&terms, &payload, &changed).is_err());
}

/// The old HTTP client test's access answers, from the contract's facts through the fold.
#[test]
fn contract_payments_fold_into_access_until_cancelled_and_refunded() {
    let terms = terms();
    let (_, quote, receipt) = reserved(&terms, &order());
    let mut effects = Vec::<Effect>::new();
    let mut answer = |events: &[VerifiedPaymentEvent]| {
        for event in events {
            let payload = contract::payment_payload(&terms, event, &receipt, &quote.effects, &identity(), "commerce").unwrap();
            effects.extend(admit(&terms, &payload).effects.into_iter().map(|proven| proven.effect));
        }
        let request: AccessRequest = serde_json::from_value(json!({
            "subject": identity().account_id, "effects": effects, "lifecycle": lifecycle(), "now_ms": 1796472120000i64,
            "offers": [
                {"id":"offer:forehand","access_refs":["access:forehand"],"price_options":[{"id":"monthly","amount_cents":24900,"payment_timing":"monthly"}]},
                {"id":"offer:lesson","access_refs":["access:lesson"],"price_options":[{"id":"once","amount_cents":2900,"payment_timing":"one_time"}]}
            ]
        })).unwrap();
        held_access(&request).unwrap()["held_access_refs"].clone()
    };
    assert_eq!(answer(&[payment("evt-paid", "payment.confirmed", true)]), json!(["access:forehand", "access:lesson"]));
    assert_eq!(answer(&[payment("evt-ended", "subscription.ended", false)]), json!(["access:lesson"]));
    assert_eq!(answer(&[payment("evt-refund", "payment.refunded", true)]), json!([]));
}

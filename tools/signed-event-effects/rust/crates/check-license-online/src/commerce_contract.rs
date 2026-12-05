//! Commerce material at the original signed-event boundary. Pricing and verified
//! provider records are supplied by their existing owners. This module creates
//! and validates signed facts with the original Rust core; it contains no catalog.
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, bail, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use signed_event_effects::{canonical_hash, EffectRecord, Evaluation, EventFact, EventPayload};

pub const COMMERCE_CONTRACT: &str = "take-payments.signed-commerce";
pub const QUOTE_RELATION: &str = "checkout.quote_reserved";
pub const QUOTE_FIELDS: &[&str] = &[
    "commerce_contract", "checkout_attempt_id", "quote_reservation_id", "quote_item_key", "offer_id", "price_option_id",
    "amount_due_today_cents", "recurring_amount_cents", "validated_amount_cents", "currency",
    "cadence", "payment_mode", "billing_mode", "quantity", "unit_count", "access_refs", "trial_days",
    "canonical_plan_id", "installment_count", "schedule_json", "order_amount_due_today_cents",
    "order_recurring_amount_cents", "email_proof_hash",
];
pub const PAYMENT_FIELDS: &[&str] = &[
    "commerce_contract", "provider_event_id", "provider_object_ref", "subscription_id",
    "payment_intent_ref", "offer_id", "price_option_id", "amount_due_today_cents", "recurring_amount_cents",
    "validated_amount_cents", "currency", "payment_status", "cadence", "payment_mode", "billing_mode",
    "checkout_attempt_id", "quantity", "unit_count", "installment_count", "full_reversal",
    "order_episode_ref", "order_line_key", "account_subject", "email_proof_hash",
    "event_id", "occurred_at", "fact_id", "relation",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EstablishedIdentity {
    pub account_id: String,
    pub email_proof_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutQuote {
    pub checkout_attempt_id: String,
    pub checkout_started_at: String,
    pub offer_id: String,
    pub price_option_id: String,
    pub amount_due_today_cents: String,
    pub recurring_amount_cents: String,
    pub validated_amount_cents: String,
    pub currency: String,
    #[serde(default)] pub cadence: Value,
    #[serde(default)] pub payment_mode: Value,
    #[serde(default)] pub billing_mode: Value,
    #[serde(default)] pub unit_count: Option<u64>,
    #[serde(default)] pub trial_days: Option<u64>,
    #[serde(default)] pub canonical_plan_id: Option<String>,
    #[serde(default)] pub installment_count: Option<u64>,
    #[serde(default)] pub schedule: Option<Value>,
    #[serde(default)] pub access_refs: Vec<String>,
}

fn one() -> u64 { 1 }

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct QuotedLine {
    pub quote: CheckoutQuote,
    #[serde(default = "one")] pub quantity: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct QuotedOrder {
    pub lines: Vec<QuotedLine>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReserveOrder {
    pub order: QuotedOrder,
    pub attempt_id: String,
    pub started_at: String,
    #[serde(default)] pub identity: Option<EstablishedIdentity>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteReceipt {
    pub attempt_id: String,
    pub quote_reservation_id: String,
    pub subject: String,
    /// Original provider transport name; this is the admitted event identity.
    pub policy_hash: String,
    /// Original core canonical-CBOR identity of the individual effect proofs.
    pub effects_hash: String,
    #[serde(default)] pub metadata: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct VerifiedPaymentEvent {
    pub event_id: String,
    pub occurred_at: DateTime<Utc>,
    pub facts: Vec<EventFact>,
    #[serde(default)] pub no_item_effect: Option<NoItemEffect>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoItemEffect { UnallocatedPartialRefund }

fn nonempty(value: &str, name: &str) -> Result<()> {
    if value.is_empty() || value.len() > 4096 || value.chars().any(char::is_control) {
        bail!("{name} must be nonempty text without control characters");
    }
    Ok(())
}
fn hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn hash(value: &str) -> bool { value.strip_prefix("1f:").map(hex64).unwrap_or(false) }
pub fn validate_identity(identity: &EstablishedIdentity) -> Result<()> {
    if !identity.account_id.strip_prefix("bitfield-account-").map(hex64).unwrap_or(false)
        || !hash(&identity.email_proof_hash) {
        bail!("the original identity owner must supply an established account and email proof identity");
    }
    Ok(())
}
fn money(value: &str) -> Result<u128> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        bail!("server quote amounts must be nonnegative integer-cent strings");
    }
    value.parse().map_err(|_| anyhow!("server quote amount exceeds the integer-cent bound"))
}
fn times(value: &str, quantity: u64) -> Result<String> {
    money(value)?.checked_mul(u128::from(quantity)).map(|value| value.to_string())
        .ok_or_else(|| anyhow!("server quote total exceeds the integer-cent bound"))
}
fn public_fields(fields: &[&str], given: BTreeMap<String, Value>) -> BTreeMap<String, Value> {
    fields.iter().map(|key| ((*key).to_string(), given.get(*key).cloned().unwrap_or(Value::Null))).collect()
}
fn attr_text<'a>(attributes: &'a BTreeMap<String, Value>, key: &str) -> Result<&'a str> {
    attributes.get(key).and_then(Value::as_str).filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("required signed material {key} is missing"))
}
fn value_text(value: Option<&Value>) -> Option<String> {
    match value { Some(Value::String(value)) => Some(value.clone()), Some(Value::Number(value)) => Some(value.to_string()), _ => None }
}
fn optional_text(attributes: &BTreeMap<String, Value>, key: &str) -> Option<String> {
    attributes.get(key).and_then(Value::as_str).filter(|value| !value.is_empty()).map(str::to_owned)
}
fn provider_refs(attributes: &BTreeMap<String, Value>) -> BTreeSet<String> {
    ["subscription_id", "payment_intent_ref", "provider_object_ref", "completion_ref"]
        .iter().filter_map(|key| optional_text(attributes, key)).collect()
}
fn changed(message: &str) -> anyhow::Error { anyhow!("quote_changed: {message}") }
pub fn reservation_id(attempt: &str) -> String { format!("quote-reserved-{attempt}") }
pub fn attempt_subject(attempt: &str) -> String { format!("checkout-attempt-{attempt}") }

pub fn quote_payload(input: &ReserveOrder, namespace: &str) -> Result<EventPayload> {
    nonempty(namespace, "namespace")?;
    nonempty(&input.attempt_id, "checkout attempt")?;
    let occurred_at = DateTime::parse_from_rfc3339(&input.started_at)?.with_timezone(&Utc);
    if input.order.lines.is_empty() { bail!("a server-created order needs at least one quoted item"); }
    if let Some(identity) = &input.identity { validate_identity(identity)?; }
    let subject = input.identity.as_ref().map(|identity| identity.account_id.clone())
        .unwrap_or_else(|| attempt_subject(&input.attempt_id));
    let id = reservation_id(&input.attempt_id);
    let currency = &input.order.lines[0].quote.currency;
    if currency.len() != 3 || !currency.bytes().all(|byte| byte.is_ascii_lowercase()) {
        bail!("the server quote must supply its lowercase currency code");
    }
    let mut initial = 0u128;
    let mut recurring = 0u128;
    let mut items = BTreeSet::new();
    for line in &input.order.lines {
        let quote = &line.quote;
        if quote.checkout_attempt_id != input.attempt_id || quote.checkout_started_at != input.started_at
            || quote.currency != *currency || line.quantity == 0 {
            bail!("reserve each server quote under its unchanged attempt, start time, currency and positive quantity");
        }
        nonempty(&quote.offer_id, "offer")?;
        nonempty(&quote.price_option_id, "price option")?;
        if !items.insert((&quote.offer_id, &quote.price_option_id)) { bail!("an order contains a duplicate quoted item"); }
        initial = initial.checked_add(money(&times(&quote.amount_due_today_cents, line.quantity)?)?)
            .ok_or_else(|| anyhow!("server quote initial total overflows"))?;
        recurring = recurring.checked_add(money(&times(&quote.recurring_amount_cents, line.quantity)?)?)
            .ok_or_else(|| anyhow!("server quote recurring total overflows"))?;
    }
    let mut facts = Vec::new();
    for line in &input.order.lines {
        let quote = &line.quote;
        let mut attributes = BTreeMap::from([
            ("commerce_contract".into(), json!(COMMERCE_CONTRACT)),
            ("checkout_attempt_id".into(), json!(input.attempt_id)),
            ("quote_reservation_id".into(), json!(id)),
            ("quote_item_key".into(), json!(serde_json::to_string(&[&id, &quote.offer_id, &quote.price_option_id])?)),
            ("offer_id".into(), json!(quote.offer_id)),
            ("price_option_id".into(), json!(quote.price_option_id)),
            ("amount_due_today_cents".into(), json!(times(&quote.amount_due_today_cents, line.quantity)?)),
            ("recurring_amount_cents".into(), json!(times(&quote.recurring_amount_cents, line.quantity)?)),
            ("validated_amount_cents".into(), json!(times(&quote.validated_amount_cents, line.quantity)?)),
            ("currency".into(), json!(quote.currency)),
            ("cadence".into(), quote.cadence.clone()),
            ("payment_mode".into(), quote.payment_mode.clone()),
            ("billing_mode".into(), quote.billing_mode.clone()),
            ("quantity".into(), json!(line.quantity)),
            ("unit_count".into(), json!(quote.unit_count)),
            ("access_refs".into(), json!(quote.access_refs)),
            ("trial_days".into(), json!(quote.trial_days.unwrap_or(0).to_string())),
            ("canonical_plan_id".into(), json!(quote.canonical_plan_id)),
            ("installment_count".into(), quote.installment_count.map(|count| json!(count.to_string())).unwrap_or(Value::Null)),
            ("schedule_json".into(), quote.schedule.as_ref().map(serde_json::to_string).transpose()?.map(Value::String).unwrap_or(Value::Null)),
            ("order_amount_due_today_cents".into(), json!(initial.to_string())),
            ("order_recurring_amount_cents".into(), json!(recurring.to_string())),
        ]);
        if let Some(identity) = &input.identity {
            attributes.insert("email_proof_hash".into(), json!(identity.email_proof_hash));
        }
        facts.push(EventFact {
            fact_id: format!("{id}:quote:{}", serde_json::to_string(&[&quote.offer_id, &quote.price_option_id])?),
            subject: subject.clone(), relation: QUOTE_RELATION.into(), object: quote.offer_id.clone(),
            attributes: public_fields(QUOTE_FIELDS, attributes),
        });
    }
    Ok(EventPayload { event_id: id.clone(), namespace: namespace.into(), occurred_at,
        idempotency_key: id, supersedes: Vec::new(), facts })
}

fn reserved_effects<'a>(effects: &'a [EffectRecord], subject: &str, id: &str) -> Result<Vec<&'a EffectRecord>> {
    let selected = effects.iter().filter(|effect| effect.kind == "quote_reservation"
        && effect.subject.as_deref() == Some(subject) && effect.source_event_ids.iter().any(|source| source == id))
        .collect::<Vec<_>>();
    if selected.is_empty() || selected.iter().any(|effect| !hash(&effect.proof.canonical_hash)
        || effect.material.get("quote_reservation_id") != Some(&json!(id))
        || effect.object.as_deref() != effect.material.get("offer_id").and_then(Value::as_str)) {
        return Err(changed("the authority did not project the admitted item reservation"));
    }
    Ok(selected)
}
fn effects_hash(effects: &[&EffectRecord]) -> Result<String> {
    let mut identities = effects.iter().map(|effect| (&effect.effect_id, &effect.proof.canonical_hash)).collect::<Vec<_>>();
    identities.sort();
    canonical_hash(&identities).map_err(Into::into)
}

pub fn quote_receipt(payload: &EventPayload, evaluation: &Evaluation) -> Result<QuoteReceipt> {
    let first = payload.facts.first().ok_or_else(|| anyhow!("a quote has no item facts"))?;
    let attempt = attr_text(&first.attributes, "checkout_attempt_id")?;
    let effects = reserved_effects(&evaluation.effects, &first.subject, &payload.event_id)?;
    if effects.len() != payload.facts.len() { return Err(changed("the projected quote item count differs")); }
    for fact in &payload.facts {
        let matching = effects.iter().filter(|effect| effect.object.as_deref() == Some(fact.object.as_str())
            && effect.material.get("price_option_id") == fact.attributes.get("price_option_id")).collect::<Vec<_>>();
        if matching.len() != 1 || QUOTE_FIELDS.iter().any(|key| matching[0].material.get(*key) != fact.attributes.get(*key)) {
            return Err(changed("the native policy did not preserve every server-priced item term"));
        }
    }
    let event_hash = canonical_hash(payload)?;
    if evaluation.event_hashes.get(&payload.event_id) != Some(&event_hash) {
        bail!("the original authority did not acknowledge this canonical event");
    }
    let effect_hash = effects_hash(&effects)?;
    Ok(QuoteReceipt { attempt_id: attempt.into(), quote_reservation_id: payload.event_id.clone(),
        subject: first.subject.clone(), policy_hash: event_hash.clone(), effects_hash: effect_hash.clone(),
        metadata: BTreeMap::from([
            ("quote_reservation_id".into(), payload.event_id.clone()), ("policy_hash".into(), event_hash),
            ("quote_effects_hash".into(), effect_hash), ("quote_subject".into(), first.subject.clone()),
        ]) })
}

pub fn authenticate_reservation<'a>(receipt: &QuoteReceipt, effects: &'a [EffectRecord]) -> Result<Vec<&'a EffectRecord>> {
    nonempty(&receipt.attempt_id, "checkout attempt")?;
    if receipt.quote_reservation_id != reservation_id(&receipt.attempt_id) || !hash(&receipt.policy_hash)
        || !hash(&receipt.effects_hash) { return Err(changed("the provider receipt does not name an original admitted quote")); }
    let selected = reserved_effects(effects, &receipt.subject, &receipt.quote_reservation_id)?;
    if selected.iter().any(|effect| effect.material.get("checkout_attempt_id") != Some(&json!(receipt.attempt_id)))
        || effects_hash(&selected)? != receipt.effects_hash {
        return Err(changed("the admitted quote proofs differ from the provider receipt"));
    }
    Ok(selected)
}

pub fn payment_payload(event: &VerifiedPaymentEvent, receipt: &QuoteReceipt, quote_effects: &[EffectRecord],
    identity: &EstablishedIdentity, namespace: &str) -> Result<EventPayload> {
    payment_payload_with_related(event, receipt, quote_effects, identity, namespace, &[])
}

/// Related events come from the existing verified payment keeper. They only
/// complete a terminal single-item event's original episode; they cannot create
/// a quote, choose a different buyer, or introduce another catalog.
pub fn payment_payload_with_related(event: &VerifiedPaymentEvent, receipt: &QuoteReceipt, quote_effects: &[EffectRecord],
    identity: &EstablishedIdentity, namespace: &str, related: &[VerifiedPaymentEvent]) -> Result<EventPayload> {
    validate_identity(identity)?;
    nonempty(&event.event_id, "verified payment event")?;
    nonempty(namespace, "namespace")?;
    if event.facts.is_empty() && event.no_item_effect.is_none() {
        bail!("the verified payment owner supplied no safe item facts");
    }
    if !event.facts.is_empty() && event.no_item_effect.is_some() {
        bail!("a no-item-effect payment must not also claim item facts");
    }
    if receipt.subject != attempt_subject(&receipt.attempt_id) && receipt.subject != identity.account_id {
        bail!("the verified provider buyer differs from the account that reserved the quote");
    }
    let reserved = authenticate_reservation(receipt, quote_effects)?;
    let mut seen = BTreeSet::new();
    let mut facts = Vec::new();
    for source_fact in &event.facts {
        let mut resolved_fact = source_fact.clone();
        if ["subscription.ended", "payment.refunded"].contains(&source_fact.relation.as_str())
            && optional_text(&source_fact.attributes, "order_episode_ref").is_none() {
            if reserved.len() != 1 { bail!("a terminal event needs the verified owner's item-level order facts"); }
            let quote = reserved[0];
            let offer = quote.object.as_deref().ok_or_else(|| changed("the quote has no item"))?;
            let option = quote.material.get("price_option_id").and_then(Value::as_str).ok_or_else(|| changed("the quote has no option"))?;
            if !source_fact.object.is_empty() && source_fact.object != offer
                || optional_text(&source_fact.attributes, "offer_id").map(|value| value != offer).unwrap_or(false)
                || optional_text(&source_fact.attributes, "price_option_id").map(|value| value != option).unwrap_or(false) {
                return Err(changed("the terminal event conflicts with its sole authenticated quote item"));
            }
            let refs = provider_refs(&source_fact.attributes);
            let refund_pi = if source_fact.relation == "payment.refunded" {
                optional_text(&source_fact.attributes, "payment_intent_ref")
            } else { None };
            let candidates = related.iter().flat_map(|event| event.facts.iter())
                .filter(|paid| ["payment.confirmed", "subscription.renewed"].contains(&paid.relation.as_str())
                    && paid.object == offer && optional_text(&paid.attributes, "price_option_id").as_deref() == Some(option)
                    && refund_pi.as_ref().map(|pi| optional_text(&paid.attributes, "payment_intent_ref").as_ref() == Some(pi)
                        || optional_text(&paid.attributes, "provider_object_ref").as_ref() == Some(pi)).unwrap_or(true)
                    && !refs.is_disjoint(&provider_refs(&paid.attributes))).collect::<Vec<_>>();
            let episodes = candidates.iter().filter_map(|paid| {
                optional_text(&paid.attributes, "subscription_id")
                    .or_else(|| optional_text(&paid.attributes, "payment_intent_ref"))
                    .or_else(|| optional_text(&paid.attributes, "provider_object_ref"))
            }).collect::<BTreeSet<_>>();
            if episodes.len() != 1 { bail!("the terminal event needs one matching verified paid episode"); }
            let paid = candidates.first().ok_or_else(|| anyhow!("the terminal event has no verified paid item"))?;
            resolved_fact.object = offer.into();
            resolved_fact.attributes.insert("offer_id".into(), json!(offer));
            resolved_fact.attributes.insert("price_option_id".into(), json!(option));
            // A cancellation belongs to the subscription, not whichever paid
            // invoice happened to be read first. Later catch-up must not change
            // its immutable signed payload by selecting another invoice's PI.
            let keys: &[&str] = if source_fact.relation == "subscription.ended" { &["subscription_id"] }
                else { &["subscription_id", "payment_intent_ref"] };
            for &key in keys {
                if let Some(value) = optional_text(&paid.attributes, key) {
                    if optional_text(&source_fact.attributes, key).map(|given| given != value).unwrap_or(false) {
                        bail!("the terminal event conflicts with its verified paid episode");
                    }
                    resolved_fact.attributes.insert(key.into(), json!(value));
                }
            }
            if source_fact.relation == "subscription.ended" && optional_text(&resolved_fact.attributes, "subscription_id").is_none() {
                bail!("the cancellation's verified paid item does not name its subscription");
            }
        }
        let fact = &resolved_fact;
        if !seen.insert(fact.fact_id.clone()) { bail!("the verified payment repeats an item fact"); }
        if attr_text(&fact.attributes, "offer_id")? != fact.object {
            return Err(changed("the payment's material offer differs from its quoted item"));
        }
        if let Some(attempt) = fact.attributes.get("checkout_attempt_id").filter(|value| !value.is_null()) {
            if attempt.as_str() != Some(receipt.attempt_id.as_str()) {
                return Err(changed("the payment names a different checkout attempt"));
            }
        }
        attr_text(&fact.attributes, "provider_event_id")?;
        let option = attr_text(&fact.attributes, "price_option_id")?;
        let quotes = reserved.iter().filter(|quote| quote.object.as_deref() == Some(fact.object.as_str())
            && quote.material.get("price_option_id").and_then(Value::as_str) == Some(option)).collect::<Vec<_>>();
        if quotes.len() != 1 { return Err(changed("a provider item is outside the admitted quote")); }
        let quote = quotes[0];
        let paid = fact.relation == "payment.confirmed" || fact.relation == "subscription.renewed";
        let provider_ref = attr_text(&fact.attributes, "provider_object_ref")?;
        if paid {
            let initial_field = if fact.relation == "subscription.renewed" { "recurring_amount_cents" } else { "amount_due_today_cents" };
            for (provider, expected) in [("amount_due_today_cents", initial_field),
                ("recurring_amount_cents", "recurring_amount_cents"), ("currency", "currency")] {
                if value_text(fact.attributes.get(provider)) != value_text(quote.material.get(expected)) {
                    return Err(changed("the verified provider terms differ from the admitted quote"));
                }
            }
            if money(attr_text(&quote.material, "recurring_amount_cents")?)? > 0 {
                attr_text(&fact.attributes, "subscription_id")?;
            }
        }
        let mut attributes = fact.attributes.clone();
        // These terms are owned by the authenticated server quote. Optional
        // webhook enrichment must not change an already admitted payment.
        for key in ["offer_id", "price_option_id", "recurring_amount_cents", "validated_amount_cents", "cadence",
            "payment_mode", "billing_mode", "quantity", "unit_count", "installment_count"] {
            if ["quantity", "unit_count", "installment_count"].contains(&key) {
                if let Some(given) = fact.attributes.get(key).filter(|value| !value.is_null()) {
                    if value_text(Some(given)) != value_text(quote.material.get(key)) {
                        return Err(changed("a verified item quantity or schedule differs from the quote"));
                    }
                }
            }
            attributes.insert(key.into(), quote.material.get(key).cloned().unwrap_or(Value::Null));
        }
        attributes.insert("checkout_attempt_id".into(), json!(receipt.attempt_id));
        if provider_ref.starts_with("pi_") {
            if optional_text(&fact.attributes, "payment_intent_ref").map(|given| given != provider_ref).unwrap_or(false) {
                bail!("the verified payment references disagree");
            }
            attributes.insert("payment_intent_ref".into(), json!(provider_ref));
        }
        if paid {
            let amount = if fact.relation == "subscription.renewed" { "recurring_amount_cents" } else { "amount_due_today_cents" };
            attributes.insert("amount_due_today_cents".into(), quote.material[amount].clone());
            attributes.insert("currency".into(), quote.material["currency"].clone());
        }
        for (key, value) in [
            ("commerce_contract", json!(COMMERCE_CONTRACT)), ("account_subject", json!(identity.account_id)),
            ("email_proof_hash", json!(identity.email_proof_hash)), ("event_id", json!(event.event_id)),
            ("occurred_at", json!(event.occurred_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))),
            ("fact_id", json!(fact.fact_id)), ("relation", json!(fact.relation)),
        ] { attributes.insert(key.into(), value); }
        facts.push(EventFact { fact_id: fact.fact_id.clone(), subject: identity.account_id.clone(),
            relation: fact.relation.clone(), object: fact.object.clone(), attributes: public_fields(PAYMENT_FIELDS, attributes) });
    }
    Ok(EventPayload { event_id: event.event_id.clone(), namespace: namespace.into(), occurred_at: event.occurred_at.clone(),
        idempotency_key: event.event_id.clone(), supersedes: Vec::new(), facts })
}

pub fn verify_payment_projection(payload: &EventPayload, evaluation: &Evaluation) -> Result<()> {
    if evaluation.event_hashes.get(&payload.event_id) != Some(&canonical_hash(payload)?) {
        bail!("the original authority did not acknowledge this canonical payment event");
    }
    let effects = evaluation.effects.iter().filter(|effect| effect.source_event_ids.contains(&payload.event_id)
        && effect.material.get("commerce_contract") == Some(&json!(COMMERCE_CONTRACT))
        && effect.material.get("event_id") == Some(&json!(payload.event_id))).collect::<Vec<_>>();
    if effects.len() != payload.facts.len() { bail!("the original authority did not project every verified payment item"); }
    for fact in &payload.facts {
        let matching = effects.iter().filter(|effect| effect.subject.as_deref() == Some(fact.subject.as_str())
            && effect.object.as_deref() == Some(fact.object.as_str())
            && effect.material.get("fact_id") == Some(&json!(fact.fact_id))).collect::<Vec<_>>();
        if matching.len() != 1 || !hash(&matching[0].proof.canonical_hash)
            || PAYMENT_FIELDS.iter().any(|key| matching[0].material.get(*key) != fact.attributes.get(*key)) {
            bail!("the original authority did not preserve the verified payment item material");
        }
    }
    Ok(())
}

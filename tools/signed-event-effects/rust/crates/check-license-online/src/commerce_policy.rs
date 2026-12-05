//! Add the existing paid-access event DATA to an original signed lifecycle
//! bundle. This follows the original additive bundle merge owner. It never
//! changes a signer, namespace grant, old rule, or observed readiness fact.
use std::collections::BTreeMap;
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use signed_event_effects::{EffectRule, EffectTemplate, FactField, FactSelector, Predicate, ValueRef, ValueSource};
use crate::commerce_contract::{COMMERCE_CONTRACT, QUOTE_RELATION, PAYMENT_FIELDS, QUOTE_FIELDS};
use crate::signed_event_effect_state::SignedEventEffectLifecycleBundle;

fn attribute(alias: &str, key: &str) -> ValueSource {
    ValueSource::Field { value_ref: ValueRef { alias: alias.into(), field: FactField::Attribute { key: key.into() } } }
}
fn field(alias: &str, field: FactField) -> ValueSource {
    ValueSource::Field { value_ref: ValueRef { alias: alias.into(), field } }
}
fn literal(value: Value) -> ValueSource { ValueSource::Literal { value } }
fn material(alias: &str, fields: &[&str]) -> BTreeMap<String, ValueSource> {
    fields.iter().map(|key| ((*key).into(), attribute(alias, key))).collect()
}
fn selector(alias: &str, relation: &str) -> FactSelector {
    FactSelector { alias: alias.into(), subject: None, relation: Some(relation.into()), object: None,
        attributes: BTreeMap::from([("commerce_contract".into(), json!(COMMERCE_CONTRACT))]) }
}
fn quote_rule() -> EffectRule {
    let mut material = material("quote", QUOTE_FIELDS);
    material.insert("status".into(), literal(json!("reserved")));
    EffectRule {
        rule_id: "take-payments:quote-reserved".into(),
        selectors: vec![selector("quote", QUOTE_RELATION)], predicates: Vec::new(),
        effects: vec![EffectTemplate {
            effect_id: vec![literal(json!("quote_reservation")), attribute("quote", "quote_item_key")],
            kind: "quote_reservation".into(), subject: Some(field("quote", FactField::Subject)),
            object: Some(field("quote", FactField::Object)), material,
        }],
    }
}
fn required_text<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    row.get(key).and_then(Value::as_str).filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("payment rule needs {key}"))
}
fn clean(value: &str) -> String {
    let mut result = String::new();
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() { result.push(ch); }
        else if !result.ends_with('_') && !result.is_empty() { result.push('_'); }
    }
    result.trim_end_matches('_').into()
}
fn payment_rule(row: &Value) -> Result<EffectRule> {
    let id = required_text(row, "rule_id")?;
    let relation = required_text(row, "relation")?;
    let kind = required_text(row, "effect_kind")?;
    let material_data = row.get("material").ok_or_else(|| anyhow!("payment rule needs material"))?;
    if row.get("subject") != Some(&json!({"from":"attribute","key":"customer_email","fallback":{"from":"attribute","key":"provider_object_ref"}}))
        || row.get("object") != Some(&json!({"from":"attribute","key":"offer_id","fallback":{"from":"attribute","key":"provider_object_ref"}}))
        || row.get("objects").and_then(Value::as_array).map(|values| !values.is_empty()).unwrap_or(false)
        || row.get("relations").and_then(Value::as_array).map(|values| !values.is_empty()).unwrap_or(false)
        || material_data.get("include_attributes") != Some(&json!(true))
        || material_data.get("include_event_fields") != Some(&json!(["event_id", "occurred_at"]))
        || material_data.get("include_fact_fields") != Some(&json!(["fact_id", "relation"])) {
        bail!("payment rule {id} is outside the reviewed signed contract; never silently replace a personal rule");
    }
    let required = row.get("required_attributes").and_then(Value::as_array)
        .ok_or_else(|| anyhow!("payment rule {id} needs its required attributes"))?;
    let mut predicates = Vec::new();
    for key in required {
        let key = key.as_str().ok_or_else(|| anyhow!("payment rule attribute must be text"))?;
        if !PAYMENT_FIELDS.contains(&key) { bail!("payment rule {id} requires a field outside the public signed contract"); }
        for value in [Value::Null, json!("")] {
            predicates.push(Predicate::ValueNotEquals {
                left: ValueRef { alias: "payment".into(), field: FactField::Attribute { key: key.into() } }, value,
            });
        }
    }
    let mut material = material("payment", PAYMENT_FIELDS);
    if let Some(constants) = material_data.get("constants") {
        for (key, value) in constants.as_object().ok_or_else(|| anyhow!("payment rule constants must be an object"))? {
            if PAYMENT_FIELDS.contains(&key.as_str()) {
                bail!("payment rule {id} would replace a verified payment field with a constant");
            }
            material.insert(key.clone(), literal(value.clone()));
        }
    }
    let prefix = row.get("effect_id_prefix").and_then(Value::as_str).unwrap_or(kind);
    Ok(EffectRule {
        rule_id: format!("take-payments:{id}"), selectors: vec![selector("payment", relation)], predicates,
        effects: vec![EffectTemplate {
            effect_id: vec![literal(json!(clean(prefix))), attribute("payment", "event_id"), attribute("payment", "fact_id")],
            kind: kind.into(), subject: Some(field("payment", FactField::Subject)),
            object: Some(field("payment", FactField::Object)), material,
        }],
    })
}

#[derive(Debug, Serialize)]
pub struct CommercePolicyMergeReport { pub added_rule_ids: Vec<String> }

pub fn merge_payment_policy(bundle: &mut SignedEventEffectLifecycleBundle, supplied_rules: &Value,
    namespace: &str) -> Result<CommercePolicyMergeReport> {
    if bundle.schema != "signed-event-effects.lifecycle" || bundle.bundle_id.is_empty()
        || !bundle.rule_graph.authorities.iter().any(|authority| authority.namespaces.iter().any(|name| name == namespace)) {
        bail!("supply the original lifecycle bundle with its existing commerce signer authority");
    }
    let rows = supplied_rules.as_array().or_else(|| supplied_rules.get("effect_rules").and_then(Value::as_array))
        .filter(|rows| !rows.is_empty()).ok_or_else(|| anyhow!("supply the canonical payment effect-rule rows"))?;
    let mut additions = vec![quote_rule()];
    for row in rows { additions.push(payment_rule(row)?); }
    let mut ids = std::collections::BTreeSet::new();
    let mut added = Vec::new();
    // Validate the entire addition before changing even the in-memory bundle.
    for rule in &additions {
        if !ids.insert(&rule.rule_id) { bail!("payment policy repeats a rule identity"); }
        let existing = bundle.rule_graph.emit.iter().filter(|old| old.rule_id == rule.rule_id).collect::<Vec<_>>();
        if existing.len() > 1 || existing.len() == 1 && existing[0] != rule {
            bail!("the original policy contains a different rule at {}; review that migration explicitly", rule.rule_id);
        }
    }
    for rule in additions {
        if !bundle.rule_graph.emit.iter().any(|old| old.rule_id == rule.rule_id) {
            added.push(rule.rule_id.clone());
            bundle.rule_graph.emit.push(rule);
        }
    }
    if !added.is_empty() { bundle.signed_at = "1970-01-01T00:00:00Z".into(); }
    Ok(CommercePolicyMergeReport { added_rule_ids: added })
}

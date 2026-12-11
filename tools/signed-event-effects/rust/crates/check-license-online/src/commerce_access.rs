//! The existing paid-access episode and grant fold, moved into the Rust owner.
//!
//! Source: Trillion-X/trillion-workshop 6a1898260725de10c91ec5d19595c3c12c26b5ea,
//! tools/paid-access/read-data/{effect-lifecycle.mjs,read-granted-access-refs.ts,
//! who-holds-access.mjs}. Offers, lifecycle transitions and allowances remain DATA.
//! The private CommerceClient supplies actual admitted effects and binds identity.
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

use anyhow::{bail, Result};
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use icu_collator::{
    options::{AlternateHandling, CaseLevel, CollatorOptions, Strength},
    preferences::{CollationCaseFirst, CollationNumericOrdering},
    Collator, CollatorBorrowed, CollatorPreferences,
};
use icu_locale_core::locale;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use signed_event_effects::EffectRecord;

const DAY_MS: f64 = 86_400_000.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn yes() -> bool { true }

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessInput {
    #[serde(default)]
    pub now_ms: Option<Value>,
    #[serde(default)]
    pub offers: Vec<Value>,
    pub lifecycle: Value,
    #[serde(default)]
    pub grants: Vec<Value>,
    #[serde(default)]
    pub manual_grant_subject: Option<String>,
    #[serde(default)]
    pub include_effect_grants: bool,
    #[serde(default = "yes")]
    pub require_subject_scope: bool,
    #[serde(default)]
    pub problems: Vec<Value>,
}

#[derive(Debug, Clone, Serialize)]
struct EpisodeEvent {
    effect_id: String,
    kind: String,
    at: String,
}

#[derive(Debug, Clone, Serialize)]
struct Episode {
    episode_ref: String,
    offer_id: Option<String>,
    subject: Option<String>,
    state: Option<String>,
    started_at: Option<String>,
    events: Vec<EpisodeEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    price_option_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    order_lines: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    repeat_state: Option<String>,
}

#[derive(Clone)]
struct PaidOrder {
    lines: Vec<Value>,
    amount: f64,
    currency: Option<Value>,
    at: String,
    subject: Option<String>,
    payment: Option<String>,
}

#[derive(Clone)]
struct Reversal {
    full: bool,
    amount: f64,
    currency: Option<Value>,
    at: String,
}

fn present(value: Option<&Value>) -> bool {
    !matches!(value, None | Some(Value::Null))
        && !matches!(value, Some(Value::String(text)) if text.is_empty())
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().map(|value| value != 0.0 && !value.is_nan()).unwrap_or(false),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_number(value: f64) -> String {
    if value == 0.0 { return "0".to_owned(); }
    if value.abs() >= 1e21 || value.abs() < 1e-6 {
        let scientific = format!("{value:e}");
        if let Some((mantissa, exponent)) = scientific.split_once('e') {
            if let Ok(exponent) = exponent.parse::<i32>() {
                return format!("{mantissa}e{}{exponent}", if exponent >= 0 { "+" } else { "" });
            }
        }
        return scientific;
    }
    value.to_string()
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::String(value)) => value.clone(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::Number(value)) => value.as_f64().map(js_number).unwrap_or_else(|| value.to_string()),
        Some(Value::Array(values)) => values.iter().map(|value| {
            if value.is_null() { String::new() } else { js_string(Some(value)) }
        }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
    }
}

fn nullish_text(value: Option<&Value>) -> String {
    if matches!(value, None | Some(Value::Null)) { String::new() } else { js_string(value) }
}

fn number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => if *value { 1.0 } else { 0.0 },
        Some(Value::Number(value)) => value.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(value)) => {
            let text = value.trim();
            if text.is_empty() { return 0.0; }
            for (prefix, radix) in [("0x", 16), ("0X", 16), ("0b", 2), ("0B", 2), ("0o", 8), ("0O", 8)] {
                if let Some(digits) = text.strip_prefix(prefix) {
                    return u64::from_str_radix(digits, radix).map(|value| value as f64).unwrap_or(f64::NAN);
                }
            }
            text.parse().unwrap_or(f64::NAN)
        },
        Some(Value::Array(_)) => number(Some(&Value::String(js_string(value)))),
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let value = value?.as_f64()?;
    (value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= MAX_SAFE_INTEGER).then_some(value as i64)
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map(|values| values.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default()
}

fn utf16_order(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn sorted_unique(mut values: Vec<String>) -> Vec<String> {
    values.sort_by(|a, b| utf16_order(a, b));
    values.dedup();
    values
}

// The previous owner calls String.localeCompare with the runtime's defaults.
// These are its observed en-US/sort/variant/default/non-numeric preferences,
// expressed with native ICU data rather than an identifier alphabet restriction.
// Its Unicode-equivalent ties must remain Equal: the episode fold uses stable
// ordering, including when two distinct effect IDs normalize to the same text.
fn lifecycle_collator() -> Result<CollatorBorrowed<'static>> {
    let mut preferences: CollatorPreferences = locale!("en-US").into();
    preferences.case_first = Some(CollationCaseFirst::False);
    preferences.numeric_ordering = Some(CollationNumericOrdering::False);
    let mut options = CollatorOptions::default();
    options.strength = Some(Strength::Tertiary);
    options.alternate_handling = Some(AlternateHandling::NonIgnorable);
    options.case_level = Some(CaseLevel::Off);
    Collator::try_new(preferences, options)
        .map_err(|error| anyhow::anyhow!("Cannot initialize paid-access collation: {error}"))
}

fn occurred_at(effect: &EffectRecord) -> String {
    nullish_text(effect.material.get("occurred_at"))
}

fn episode_of(effect: &EffectRecord, lifecycle: &Value) -> Option<String> {
    lifecycle.get("episode_keys").and_then(Value::as_array)?.iter().filter_map(Value::as_str)
        .find_map(|key| present(effect.material.get(key)).then(|| js_string(effect.material.get(key))))
}

fn transition_for<'a>(effect: &EffectRecord, lifecycle: &'a Value) -> Option<&'a Value> {
    lifecycle.get("transitions").and_then(Value::as_array)?.iter().find(|row| {
        if row.get("effect_kind").and_then(Value::as_str) != Some(effect.kind.as_str()) { return false; }
        let Some(when) = row.get("when").filter(|when| truthy(when)) else { return true; };
        let material = when.get("attribute").and_then(Value::as_str).and_then(|key| effect.material.get(key));
        when.get("in").and_then(Value::as_array)
            .map(|allowed| material.map(|value| allowed.contains(value)).unwrap_or(false)).unwrap_or(false)
    })
}

fn observed_lifecycle(effects: &[EffectRecord], lifecycle: &Value) -> Result<Vec<Episode>> {
    if !lifecycle.is_object() || !lifecycle.get("transitions").map(Value::is_array).unwrap_or(false) {
        bail!("A lifecycle row with transitions is needed.");
    }
    let collator = lifecycle_collator()?;
    let mut ordered: Vec<&EffectRecord> = effects.iter().collect();
    ordered.sort_by(|left, right| collator.compare(&occurred_at(left), &occurred_at(right))
        .then_with(|| collator.compare(&left.effect_id, &right.effect_id)));
    let mut episodes = Vec::<Episode>::new();
    let mut indexes = HashMap::<String, usize>::new();
    let mut orders = Vec::<(String, PaidOrder)>::new();
    let mut reversals = HashMap::<String, Vec<Reversal>>::new();
    for effect in ordered {
        let Some(reference) = episode_of(effect, lifecycle) else { continue; };
        let Some(transition) = transition_for(effect, lifecycle) else { continue; };
        let Some(to) = transition.get("to").and_then(Value::as_str) else { bail!("A lifecycle transition must name its destination state."); };
        let at = occurred_at(effect);
        let index = if let Some(index) = indexes.get(&reference) { *index } else {
            let index = episodes.len();
            indexes.insert(reference.clone(), index);
            episodes.push(Episode {
                episode_ref: reference.clone(), offer_id: None, subject: effect.subject.clone(),
                state: None, started_at: None, events: Vec::new(), price_option_id: None,
                ended_at: None, order_lines: None, repeat_state: None,
            });
            index
        };
        let episode = &mut episodes[index];
        if episode.offer_id.as_deref().map(str::is_empty).unwrap_or(true) && present(effect.material.get("offer_id")) {
            episode.offer_id = Some(js_string(effect.material.get("offer_id")));
        }
        if episode.price_option_id.as_deref().map(str::is_empty).unwrap_or(true) && present(effect.material.get("price_option_id")) {
            episode.price_option_id = Some(js_string(effect.material.get("price_option_id")));
        }
        if to == "active" && episode.state.as_deref() != Some("active") {
            episode.started_at = Some(at.clone());
            episode.ended_at = None;
        }
        if to == "ended" && episode.state.as_deref() != Some("ended") { episode.ended_at = Some(at.clone()); }
        episode.state = Some(to.to_owned());
        episode.events.push(EpisodeEvent { effect_id: effect.effect_id.clone(), kind: effect.kind.clone(), at: at.clone() });
        if to == "active" && !orders.iter().any(|(old, _)| old == &reference) {
            if let Some(lines) = effect.material.get("order_lines").and_then(Value::as_array) {
                orders.push((reference.clone(), PaidOrder {
                    lines: lines.clone(), amount: number(effect.material.get("amount_due_today_cents")),
                    currency: effect.material.get("currency").cloned(), at: at.clone(),
                    subject: effect.subject.clone(),
                    payment: present(effect.material.get("provider_object_ref")).then(|| js_string(effect.material.get("provider_object_ref"))),
                }));
            }
        }
        if to == "ended" {
            reversals.entry(reference).or_default().push(Reversal {
                full: effect.material.get("full_reversal") == Some(&Value::Bool(true)),
                amount: number(effect.material.get("amount_due_today_cents")),
                currency: effect.material.get("currency").cloned(), at,
            });
        }
    }
    for (reference, paid) in orders {
        let episode = &mut episodes[*indexes.get(&reference).expect("order episode")];
        let mut ended: Vec<&Reversal> = reversals.get(&reference).into_iter().flatten().collect();
        if let Some(payment) = paid.payment.as_ref().filter(|payment| *payment != &reference) {
            ended.extend(reversals.get(payment).into_iter().flatten());
        }
        let refund = ended.iter().find(|event| event.full || (event.currency == paid.currency && event.amount >= paid.amount));
        episode.order_lines = Some(paid.lines);
        episode.repeat_state = episode.state.clone();
        episode.subject = paid.subject;
        episode.started_at = Some(paid.at);
        episode.state = Some(if refund.is_some() { "ended" } else { "active" }.to_owned());
        episode.ended_at = refund.map(|event| event.at.clone());
    }
    Ok(episodes)
}

fn option_of<'a>(offer: &'a Value, price_option_id: Option<&str>) -> Option<&'a Value> {
    let id = price_option_id?;
    offer.get("price_options").and_then(Value::as_array).into_iter().flatten()
        .chain(offer.get("retired_price_options").and_then(Value::as_array).into_iter().flatten())
        .find(|option| option.is_object() && option.get("id").and_then(Value::as_str) == Some(id))
}

fn parse_date_ms(value: Option<&str>) -> f64 {
    let Some(text) = value else { return f64::NAN; };
    if let Ok(date) = DateTime::parse_from_rfc3339(text) { return date.timestamp_millis() as f64; }
    if let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        return date.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis() as f64;
    }
    for format in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"] {
        if let Ok(date) = NaiveDateTime::parse_from_str(text, format) { return date.and_utc().timestamp_millis() as f64; }
    }
    f64::NAN
}

fn refs_of_episode(offer: &Value, episode: &Episode, now_ms: Option<&Value>) -> Vec<String> {
    let refs = string_list(offer.get("access_refs"));
    let Some(lasts) = option_of(offer, episode.price_option_id.as_deref())
        .and_then(|option| option.get("access_lasts_days")).and_then(Value::as_object) else { return refs; };
    let started = parse_date_ms(episode.started_at.as_deref());
    let now = now_ms.and_then(Value::as_f64).unwrap_or(f64::NAN);
    refs.into_iter().filter(|access| {
        let Some(days) = lasts.get(access) else { return true; };
        let Some(days) = safe_integer(Some(days)).filter(|days| *days > 0) else { return false; };
        started.is_finite() && now.is_finite() && now >= started && now < started + days as f64 * DAY_MS
    }).collect()
}

struct CapabilityState {
    episodes: Vec<Episode>,
    active_offers: Vec<String>,
    capabilities: Vec<String>,
    limits: Map<String, Value>,
}

fn capability_state(subject: &str, effects: &[EffectRecord], input: &AccessInput) -> Result<CapabilityState> {
    let episodes: Vec<Episode> = observed_lifecycle(effects, &input.lifecycle)?.into_iter()
        .filter(|episode| episode.subject.as_deref() == Some(subject)).collect();
    let mut offer_rows = Vec::<&Value>::new();
    let mut offer_indexes = HashMap::<String, usize>::new();
    for offer in input.offers.iter().filter(|offer| offer.is_object()) {
        let Some(id) = offer.get("id").and_then(Value::as_str) else { bail!("An offer must keep its canonical string id."); };
        if let Some(index) = offer_indexes.get(id) { offer_rows[*index] = offer; } else {
            offer_indexes.insert(id.to_owned(), offer_rows.len());
            offer_rows.push(offer);
        }
    }
    let offer_of = |id: &str| offer_indexes.get(id).map(|index| offer_rows[*index]);
    let free = offer_rows.iter().filter(|offer| offer.get("price_options").and_then(Value::as_array).into_iter().flatten()
        .all(|option| !(number(option.get("amount_cents")) > 0.0)))
        .filter_map(|offer| offer.get("id").and_then(Value::as_str)).map(str::to_owned).collect::<Vec<_>>();
    let mut active = Vec::<Episode>::new();
    for episode in episodes.iter().filter(|episode| episode.state.as_deref() == Some("active")) {
        if let Some(lines) = &episode.order_lines {
            for line in lines {
                let Some(id) = line.get("offer_id").and_then(Value::as_str) else { continue; };
                let Some(option_id) = line.get("price_option_id").and_then(Value::as_str) else { continue; };
                let Some(offer) = offer_of(id) else { continue; };
                let Some(option) = option_of(offer, Some(option_id)) else { continue; };
                let timing = nullish_text(option.get("payment_timing")).trim().to_lowercase();
                let repeats = !["one_time", "one-time", "free"].contains(&timing.as_str());
                if repeats && episode.repeat_state.as_deref() != Some("active") { continue; }
                let mut item = episode.clone();
                item.offer_id = Some(id.to_owned());
                item.price_option_id = Some(option_id.to_owned());
                active.push(item);
            }
        } else if episode.offer_id.as_deref().and_then(offer_of).is_some() {
            active.push(episode.clone());
        }
    }
    let mut active_offers = free.clone();
    for episode in &active {
        if let Some(id) = &episode.offer_id {
            if !active_offers.contains(id) { active_offers.push(id.clone()); }
        }
    }
    let mut capabilities = Vec::<String>::new();
    for id in &free { capabilities.extend(string_list(offer_of(id).and_then(|offer| offer.get("access_refs")))); }
    for episode in &active {
        if let Some(offer) = episode.offer_id.as_deref().and_then(offer_of) {
            capabilities.extend(refs_of_episode(offer, episode, input.now_ms.as_ref()));
        }
    }
    let capabilities = sorted_unique(capabilities);
    let mut limits = Map::new();
    for access in &capabilities {
        let granted = active_offers.iter().filter_map(|id| offer_of(id))
            .filter(|offer| string_list(offer.get("access_refs")).contains(access))
            .map(|offer| offer.get("allowances").and_then(Value::as_array).and_then(|rows| rows.iter().find(|row|
                row.get("access").and_then(Value::as_str) == Some(access.as_str())))).collect::<Vec<_>>();
        if granted.iter().all(Option::is_some) {
            let rows = granted.into_iter().map(|row| {
                let mut row = row.unwrap().as_object().cloned().unwrap_or_default();
                row.remove("access");
                Value::Object(row)
            }).collect();
            limits.insert(access.clone(), Value::Array(rows));
        }
    }
    Ok(CapabilityState { episodes, active_offers, capabilities, limits })
}

fn trimmed(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()).unwrap_or("").to_owned()
}

fn is_terminal(kind: &str) -> bool { ["revoke", "refund", "supersede"].contains(&kind) }

fn ref_from_effect(effect: &Value) -> String {
    let material = effect.get("material");
    [trimmed(effect.get("object")), trimmed(material.and_then(|value| value.get("capability_ref"))),
        trimmed(material.and_then(|value| value.get("access_ref")))].into_iter().find(|value| !value.is_empty()).unwrap_or_default()
}

fn terminal_from_effect(effect: &Value) -> Option<String> {
    let material = effect.get("material");
    let terminal = material.and_then(|value| value.get("terminal"));
    let effect_kind = trimmed(effect.get("kind"));
    let kind = [trimmed(terminal.and_then(|value| value.get("kind"))),
        trimmed(material.and_then(|value| value.get("terminal_kind"))),
        if is_terminal(&effect_kind) { effect_kind } else { String::new() }]
        .into_iter().find(|value| !value.is_empty()).unwrap_or_default();
    if !is_terminal(&kind) { return None; }
    Some([trimmed(material.and_then(|value| value.get("revokes_grant_ref"))),
        trimmed(terminal.and_then(|value| value.get("revokes_grant_ref"))),
        trimmed(terminal.and_then(|value| value.get("supersedes_grant_ref")))]
        .into_iter().find(|value| !value.is_empty()).unwrap_or_default())
}

fn stable_unknown_key(value: Option<&Value>) -> String {
    match value {
        None => "missing".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::Number(_)) => format!("number:{}", js_string(value)),
        Some(Value::String(value)) => format!("string:{value}"),
        Some(Value::Bool(value)) => format!("boolean:{value}"),
        Some(Value::Array(_)) => "invalid:[object Array]".to_owned(),
        Some(Value::Object(_)) => "invalid:[object Object]".to_owned(),
    }
}

fn instance_ref(effect: &Value, explicit: &str) -> Result<String> {
    let material = effect.get("material");
    let grant = if explicit.is_empty() { trimmed(material.and_then(|value| value.get("grant_ref"))) } else { explicit.to_owned() };
    if !grant.is_empty() { return Ok(format!("grant:{grant}")); }
    let access = ref_from_effect(effect);
    if access.is_empty() { return Ok(String::new()); }
    Ok(format!("legacy:{}", serde_json::to_string(&vec![access,
        stable_unknown_key(material.and_then(|value| value.get("valid_from_ms")))])?))
}

// Field order is intentional: the original membership revision input is the
// JSON serialization of these instances, so serializing a sorted JSON map would
// change the revision even when all grants were unchanged.
#[derive(Debug, Clone, Serialize)]
struct GrantCandidate {
    instance_ref: String,
    access_ref: String,
    expiring: bool,
    valid_from_ms: Option<i64>,
    expires_at_ms: Option<i64>,
    invalid_time: bool,
}

#[derive(Serialize)]
struct GrantInstance {
    #[serde(flatten)]
    candidate: GrantCandidate,
    terminated: bool,
    held: bool,
}

#[derive(Serialize)]
struct Membership<'a> {
    instances: &'a [GrantInstance],
    terminated_instance_refs: &'a [String],
}

fn granted_access(effects: &[Value], now_ms: Option<&Value>) -> Result<(Vec<String>, String)> {
    let mut terminated = Vec::<String>::new();
    let mut candidates = BTreeMap::<String, BTreeMap<String, GrantCandidate>>::new();
    for effect in effects {
        let kind = trimmed(effect.get("kind"));
        if kind != "license_access" && !is_terminal(&kind) { continue; }
        let material = effect.get("material");
        let terminal = terminal_from_effect(effect);
        let negative = material.and_then(|value| value.get("access_granted")) == Some(&Value::Bool(false)) || terminal.is_some();
        if negative {
            let target = terminal.filter(|value| !value.is_empty()).unwrap_or_else(||
                trimmed(material.and_then(|value| value.get("revokes_grant_ref"))));
            let reference = instance_ref(effect, &target)?;
            if !reference.is_empty() && !terminated.contains(&reference) { terminated.push(reference); }
            continue;
        }
        if kind != "license_access" { continue; }
        let access = ref_from_effect(effect);
        let reference = instance_ref(effect, "")?;
        if access.is_empty() || reference.is_empty() { continue; }
        let from = material.and_then(|value| value.get("valid_from_ms"));
        let until = material.and_then(|value| value.get("expires_at_ms"));
        let expiring = from.is_some() || until.is_some();
        let valid_from_ms = safe_integer(from);
        let expires_at_ms = safe_integer(until);
        let invalid_time = expiring && (valid_from_ms.is_none() || expires_at_ms.is_none() || expires_at_ms <= valid_from_ms);
        let candidate = GrantCandidate { instance_ref: reference.clone(), access_ref: access, expiring,
            valid_from_ms, expires_at_ms, invalid_time };
        candidates.entry(reference).or_default().insert(serde_json::to_string(&candidate)?, candidate);
    }
    let now = safe_integer(now_ms);
    let mut instances = Vec::<GrantInstance>::new();
    for (reference, choices) in candidates {
        let candidate = if choices.len() == 1 { choices.into_values().next().unwrap() } else {
            GrantCandidate { instance_ref: reference, access_ref: String::new(), expiring: true,
                valid_from_ms: None, expires_at_ms: None, invalid_time: true }
        };
        let ended = terminated.contains(&candidate.instance_ref);
        let time_valid = !candidate.expiring || (!candidate.invalid_time && now.is_some()
            && candidate.valid_from_ms.is_some() && candidate.expires_at_ms.is_some()
            && candidate.valid_from_ms <= now && now < candidate.expires_at_ms);
        instances.push(GrantInstance { candidate, terminated: ended, held: !ended && time_valid });
    }
    let mut keyed = instances.into_iter().map(|instance| Ok((serde_json::to_string(&instance)?, instance)))
        .collect::<Result<Vec<_>>>()?;
    keyed.sort_by(|left, right| utf16_order(&left.0, &right.0));
    let instances = keyed.into_iter().map(|(_, instance)| instance).collect::<Vec<_>>();
    let held = sorted_unique(instances.iter().filter(|instance| instance.held).map(|instance| instance.candidate.access_ref.clone()).collect());
    let terminated = sorted_unique(terminated);
    let membership = serde_json::to_string(&Membership { instances: &instances, terminated_instance_refs: &terminated })?;
    Ok((held, membership))
}

/// Fold actual admitted effects for the established account. The private client
/// forces strict scope and effect-grant inclusion; the public browser supplies
/// neither these effects nor their authority. Manual grants retain the subject
/// mapping already established by the original identity owner.
pub fn held_access_from_effects(subject: &str, effects: &[EffectRecord], input: &AccessInput) -> Result<Value> {
    let buyer = subject.trim();
    if buyer.is_empty() { bail!("subject must name the buyer."); }
    if input.require_subject_scope && effects.iter().any(|effect| effect.subject.as_deref() != Some(buyer)) {
        bail!("Admitted effects must belong to the resolved buyer.");
    }
    let state = capability_state(buyer, effects, input)?;
    let manual_subject = input.manual_grant_subject.as_deref().unwrap_or(subject);
    let mut grant_effects = input.grants.iter().filter(|grant| grant.is_object()
        && grant.get("subject").and_then(Value::as_str) == Some(manual_subject)).cloned().collect::<Vec<_>>();
    if input.include_effect_grants {
        grant_effects.extend(effects.iter().map(serde_json::to_value).collect::<std::result::Result<Vec<_>, _>>()?);
    }
    let (granted, membership) = granted_access(&grant_effects, input.now_ms.as_ref())?;
    let held = sorted_unique(state.capabilities.iter().chain(granted.iter()).cloned().collect());
    Ok(json!({
        "subject": buyer, "held_access_refs": held,
        "capabilities": state.capabilities, "granted_access_refs": granted,
        "limits": state.limits, "active_offers": state.active_offers,
        "episodes": state.episodes, "membership_revision_input": membership,
        "problems": input.problems,
    }))
}

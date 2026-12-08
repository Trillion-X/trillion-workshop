//! Who holds which paid access now: one buyer's effects folded into purchase
//! episodes and the access refs their offers give, joined with the grants
//! written for them, as of the caller's clock.
//!
//! Moved from check-license-online `commerce_access.rs` (a byte-for-byte parity
//! port of the JS owner at Workshop commit 6a1898260), brought up to the JS owner
//! at c4c779938 (a cart item's full reversal and an item's unsold option), and
//! made blind to signing: effects are plain rows. Which kinds grant access, which
//! end it, and which payment timings are taken once are the lifecycle row's
//! DATA (`grants_access_kinds`, `ends_access_kinds`, `once_payment_timings`).
//! Every answer also says until when each ref is held (`holds`) and the earliest
//! future time any answer changes (`next_change_ms`), so a caller wakes once then.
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

use crate::effect::Effect;

const DAY_MS: f64 = 86_400_000.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn yes() -> bool { true }

/// The program's whole input: one buyer, their effects and the rows the fold reads.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AccessRequest {
    pub subject: String,
    #[serde(default)]
    pub effects: Vec<Effect>,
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
    order_line_key: Option<Value>,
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

/// Where one held ref comes from and when that source stops holding it
/// (`None`: until an effect changes it).
struct HoldSource {
    access_ref: String,
    until: Option<f64>,
}

/// What time does to the answer: sources holding now, and future boundaries.
#[derive(Default)]
struct Timeline {
    sources: Vec<HoldSource>,
    changes: Vec<f64>,
}

impl Timeline {
    /// A window [from, until): held now inside it; its next boundary is a change.
    fn window(&mut self, access_ref: &str, from: f64, until: f64, now: f64) -> bool {
        if now < from { self.changes.push(from); return false; }
        if now < until {
            self.changes.push(until);
            self.sources.push(HoldSource { access_ref: access_ref.to_owned(), until: Some(until) });
            return true;
        }
        false
    }
    fn lasting(&mut self, access_ref: &str) {
        self.sources.push(HoldSource { access_ref: access_ref.to_owned(), until: None });
    }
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

/// A list of names the lifecycle row must carry; without it the fold refuses
/// rather than guess which kinds grant or end access.
fn lifecycle_list(lifecycle: &Value, key: &str) -> Result<Vec<String>> {
    lifecycle.get(key).and_then(Value::as_array)
        .and_then(|values| values.iter().map(|value| value.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>())
        .ok_or_else(|| anyhow::anyhow!("The lifecycle row must list {key}."))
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

fn occurred_at(effect: &Effect) -> String {
    nullish_text(effect.material.get("occurred_at"))
}

fn episode_of(effect: &Effect, lifecycle: &Value) -> Option<String> {
    lifecycle.get("episode_keys").and_then(Value::as_array)?.iter().filter_map(Value::as_str)
        .find_map(|key| present(effect.material.get(key)).then(|| js_string(effect.material.get(key))))
}

/// A transition row's `when` names one attribute of the effect and the values it must be among (`in`) or must not be
/// among (`not_in`, which an absent attribute is never among); a `when` that gives neither list holds for no effect.
fn when_holds(when: &Value, effect: &Effect) -> bool {
    let value = when.get("attribute").and_then(Value::as_str).and_then(|key| effect.material.get(key));
    let among = |list: &Vec<Value>| value.map(|value| list.contains(value)).unwrap_or(false);
    let within = when.get("in").and_then(Value::as_array);
    let outside = when.get("not_in").and_then(Value::as_array);
    if within.is_some_and(|list| !among(list)) || outside.is_some_and(among) { return false; }
    within.is_some() || outside.is_some()
}

fn transition_for<'a>(effect: &Effect, lifecycle: &'a Value) -> Option<&'a Value> {
    lifecycle.get("transitions").and_then(Value::as_array)?.iter().find(|row| {
        if row.get("effect_kind").and_then(Value::as_str) != Some(effect.kind.as_str()) { return false; }
        row.get("when").filter(|when| truthy(when)).map(|when| when_holds(when, effect)).unwrap_or(true)
    })
}

/// A transition row that `reverses` a payment (it names the attribute that says which one, such as the payment's own
/// reference) moves an episode only when that payment is the episode's latest start: a reversal of an earlier start, while
/// a later one runs (a refund of last month's invoice after this month's was paid), leaves the episode as it is, and so does
/// a reversal that names no payment while the latest start names one (nobody can say it reverses that payment). Only a start
/// that names no payment (a purchase kept before payments were named) is moved by a reversal that names none either.
fn reverses_another_start(transition: &Value, effect: &Effect, latest_start: Option<&Map<String, Value>>) -> bool {
    let Some(key) = transition.get("reverses").and_then(Value::as_str).filter(|key| !key.is_empty()) else { return false; };
    let Some(latest) = latest_start.filter(|latest| present(latest.get(key))) else { return false; };
    !present(effect.material.get(key)) || js_string(effect.material.get(key)) != js_string(latest.get(key))
}

fn observed_lifecycle(effects: &[Effect], lifecycle: &Value) -> Result<Vec<Episode>> {
    if !lifecycle.is_object() || !lifecycle.get("transitions").map(Value::is_array).unwrap_or(false) {
        bail!("A lifecycle row with transitions is needed.");
    }
    let collator = lifecycle_collator()?;
    let mut ordered: Vec<&Effect> = effects.iter().collect();
    ordered.sort_by(|left, right| collator.compare(&occurred_at(left), &occurred_at(right))
        .then_with(|| collator.compare(&left.effect_id, &right.effect_id)));
    let mut episodes = Vec::<Episode>::new();
    let mut indexes = HashMap::<String, usize>::new();
    let mut orders = Vec::<(String, PaidOrder)>::new();
    let mut reversals = HashMap::<String, Vec<Reversal>>::new();
    let mut reversed_items = Vec::<(String, String)>::new();
    let mut latest_starts = HashMap::<String, Map<String, Value>>::new();
    for effect in ordered {
        let Some(reference) = episode_of(effect, lifecycle) else { continue; };
        let Some(transition) = transition_for(effect, lifecycle) else { continue; };
        let Some(to) = transition.get("to").and_then(Value::as_str) else { bail!("A lifecycle transition must name its destination state."); };
        if reverses_another_start(transition, effect, latest_starts.get(&reference)) { continue; }
        if to == "active" { latest_starts.insert(reference.clone(), effect.material.clone()); }
        let at = occurred_at(effect);
        let index = if let Some(index) = indexes.get(&reference) { *index } else {
            let index = episodes.len();
            indexes.insert(reference.clone(), index);
            episodes.push(Episode {
                episode_ref: reference.clone(), offer_id: None, subject: effect.subject.clone(),
                state: None, started_at: None, events: Vec::new(), price_option_id: None,
                ended_at: None, order_line_key: None, order_lines: None, repeat_state: None,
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
        if present(effect.material.get("order_line_key")) {
            episode.order_line_key = effect.material.get("order_line_key").cloned();
            // A full reversal of a specific purchased item must not be undone by
            // replay or a later renewal of that same original order episode.
            if to == "ended" && effect.material.get("full_reversal") == Some(&Value::Bool(true))
                && !reversed_items.iter().any(|(old, _)| old == &reference) {
                reversed_items.push((reference.clone(), at.clone()));
            }
        }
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
        let episode = &mut episodes[indexes[&reference]];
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
    for (reference, at) in reversed_items {
        let episode = &mut episodes[indexes[&reference]];
        episode.state = Some("ended".to_owned());
        episode.ended_at = Some(at);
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
        if let Some(midnight) = date.and_hms_opt(0, 0, 0) { return midnight.and_utc().timestamp_millis() as f64; }
    }
    for format in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"] {
        if let Ok(date) = NaiveDateTime::parse_from_str(text, format) { return date.and_utc().timestamp_millis() as f64; }
    }
    f64::NAN
}

/// The refs one active episode gives now: the offer's access refs, less each
/// one whose option-given days are over (or not yet begun, or with no clock).
fn refs_of_episode(offer: &Value, episode: &Episode, now_ms: Option<&Value>, timeline: &mut Timeline) -> Vec<String> {
    let refs = string_list(offer.get("access_refs"));
    let lasts = option_of(offer, episode.price_option_id.as_deref())
        .and_then(|option| option.get("access_lasts_days")).and_then(Value::as_object);
    let started = parse_date_ms(episode.started_at.as_deref());
    let now = now_ms.and_then(Value::as_f64).unwrap_or(f64::NAN);
    refs.into_iter().filter(|access| {
        let Some(days) = lasts.and_then(|lasts| lasts.get(access)) else { timeline.lasting(access); return true; };
        let Some(days) = safe_integer(Some(days)).filter(|days| *days > 0) else { return false; };
        started.is_finite() && now.is_finite() && timeline.window(access, started, started + days as f64 * DAY_MS, now)
    }).collect()
}

struct CapabilityState {
    episodes: Vec<Episode>,
    active_offers: Vec<String>,
    capabilities: Vec<String>,
    limits: Map<String, Value>,
}

fn capability_state(subject: &str, request: &AccessRequest, timeline: &mut Timeline) -> Result<CapabilityState> {
    let episodes: Vec<Episode> = observed_lifecycle(&request.effects, &request.lifecycle)?.into_iter()
        .filter(|episode| episode.subject.as_deref() == Some(subject)).collect();
    let once_timings = lifecycle_list(&request.lifecycle, "once_payment_timings")?;
    let mut offer_rows = Vec::<&Value>::new();
    let mut offer_indexes = HashMap::<String, usize>::new();
    for offer in request.offers.iter().filter(|offer| offer.is_object()) {
        let Some(id) = offer.get("id").and_then(Value::as_str) else { bail!("An offer must keep its canonical string id."); };
        if let Some(index) = offer_indexes.get(id) { offer_rows[*index] = offer; } else {
            offer_indexes.insert(id.to_owned(), offer_rows.len());
            offer_rows.push(offer);
        }
    }
    let offer_of = |id: &str| offer_indexes.get(id).map(|index| offer_rows[*index]);
    let free = offer_rows.iter().filter(|offer| offer.get("price_options").and_then(Value::as_array).into_iter().flatten()
        .all(|option| number(option.get("amount_cents")).partial_cmp(&0.0) != Some(Ordering::Greater)))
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
                let repeats = !once_timings.contains(&timing);
                if repeats && episode.repeat_state.as_deref() != Some("active") { continue; }
                let mut item = episode.clone();
                item.offer_id = Some(id.to_owned());
                item.price_option_id = Some(option_id.to_owned());
                active.push(item);
            }
        } else if let Some(offer) = episode.offer_id.as_deref().and_then(offer_of) {
            // A cart item names the option it was sold under; an option the
            // offer never sold (nor retired) gives nothing.
            let item = episode.order_line_key.as_ref().map(truthy).unwrap_or(false);
            if item && option_of(offer, episode.price_option_id.as_deref()).is_none() { continue; }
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
    for id in &free {
        for access in string_list(offer_of(id).and_then(|offer| offer.get("access_refs"))) {
            timeline.lasting(&access);
            capabilities.push(access);
        }
    }
    for episode in &active {
        if let Some(offer) = episode.offer_id.as_deref().and_then(offer_of) {
            capabilities.extend(refs_of_episode(offer, episode, request.now_ms.as_ref(), timeline));
        }
    }
    let capabilities = sorted_unique(capabilities);
    let mut limits = Map::new();
    for access in &capabilities {
        let granted = active_offers.iter().filter_map(|id| offer_of(id))
            .filter(|offer| string_list(offer.get("access_refs")).contains(access))
            .map(|offer| offer.get("allowances").and_then(Value::as_array).and_then(|rows| rows.iter().find(|row|
                row.get("access").and_then(Value::as_str) == Some(access.as_str())))).collect::<Option<Vec<_>>>();
        if let Some(granted) = granted {
            let rows = granted.into_iter().map(|row| {
                let mut row = row.as_object().cloned().unwrap_or_default();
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

/// The kinds the lifecycle row names: which effects grant access and which end it.
struct GrantKinds {
    grants: Vec<String>,
    ends: Vec<String>,
}

impl GrantKinds {
    fn ends(&self, kind: &str) -> bool { self.ends.iter().any(|end| end == kind) }
    fn grants(&self, kind: &str) -> bool { self.grants.iter().any(|grant| grant == kind) }
}

fn ref_from_effect(effect: &Value) -> String {
    let material = effect.get("material");
    [trimmed(effect.get("object")), trimmed(material.and_then(|value| value.get("capability_ref"))),
        trimmed(material.and_then(|value| value.get("access_ref")))].into_iter().find(|value| !value.is_empty()).unwrap_or_default()
}

fn terminal_from_effect(effect: &Value, kinds: &GrantKinds) -> Option<String> {
    let material = effect.get("material");
    let terminal = material.and_then(|value| value.get("terminal"));
    let effect_kind = trimmed(effect.get("kind"));
    let kind = [trimmed(terminal.and_then(|value| value.get("kind"))),
        trimmed(material.and_then(|value| value.get("terminal_kind"))),
        if kinds.ends(&effect_kind) { effect_kind } else { String::new() }]
        .into_iter().find(|value| !value.is_empty()).unwrap_or_default();
    if !kinds.ends(&kind) { return None; }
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

fn granted_access(effects: &[Value], now_ms: Option<&Value>, lifecycle: &Value, timeline: &mut Timeline) -> Result<(Vec<String>, String)> {
    let kinds = GrantKinds {
        grants: lifecycle_list(lifecycle, "grants_access_kinds")?,
        ends: lifecycle_list(lifecycle, "ends_access_kinds")?,
    };
    let mut terminated = Vec::<String>::new();
    let mut candidates = BTreeMap::<String, BTreeMap<String, GrantCandidate>>::new();
    for effect in effects {
        let kind = trimmed(effect.get("kind"));
        if !kinds.grants(&kind) && !kinds.ends(&kind) { continue; }
        let material = effect.get("material");
        let terminal = terminal_from_effect(effect, &kinds);
        let negative = material.and_then(|value| value.get("access_granted")) == Some(&Value::Bool(false)) || terminal.is_some();
        if negative {
            let target = terminal.filter(|value| !value.is_empty()).unwrap_or_else(||
                trimmed(material.and_then(|value| value.get("revokes_grant_ref"))));
            let reference = instance_ref(effect, &target)?;
            if !reference.is_empty() && !terminated.contains(&reference) { terminated.push(reference); }
            continue;
        }
        if !kinds.grants(&kind) { continue; }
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
        let mut choices = choices.into_values();
        let candidate = match (choices.next(), choices.next()) {
            (Some(only), None) => only,
            _ => GrantCandidate { instance_ref: reference, access_ref: String::new(), expiring: true,
                valid_from_ms: None, expires_at_ms: None, invalid_time: true },
        };
        let ended = terminated.contains(&candidate.instance_ref);
        let held = !ended && match (candidate.expiring, candidate.invalid_time, now, candidate.valid_from_ms, candidate.expires_at_ms) {
            (false, _, _, _, _) => { timeline.lasting(&candidate.access_ref); true },
            (true, false, Some(now), Some(from), Some(until)) =>
                timeline.window(&candidate.access_ref, from as f64, until as f64, now as f64),
            _ => false,
        };
        instances.push(GrantInstance { candidate, terminated: ended, held });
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

/// A whole millisecond time as JSON (an integer), or null.
fn time_value(time: Option<f64>) -> Value {
    match time {
        Some(time) if time.is_finite() && time.fract() == 0.0 && time.abs() <= MAX_SAFE_INTEGER => json!(time as i64),
        Some(time) => json!(time),
        None => Value::Null,
    }
}

/// Fold one buyer's effects, offers and grants into what they hold now, until
/// when, and the earliest future time any of it changes.
pub fn held_access(request: &AccessRequest) -> Result<Value> {
    let buyer = request.subject.trim();
    if buyer.is_empty() { bail!("subject must name the buyer."); }
    if request.require_subject_scope && request.effects.iter().any(|effect| effect.subject.as_deref() != Some(buyer)) {
        bail!("Admitted effects must belong to the resolved buyer.");
    }
    let mut timeline = Timeline::default();
    let state = capability_state(buyer, request, &mut timeline)?;
    let manual_subject = request.manual_grant_subject.as_deref().unwrap_or(&request.subject);
    let mut grant_effects = request.grants.iter().filter(|grant| grant.is_object()
        && grant.get("subject").and_then(Value::as_str) == Some(manual_subject)).cloned().collect::<Vec<_>>();
    if request.include_effect_grants {
        grant_effects.extend(request.effects.iter().map(serde_json::to_value).collect::<std::result::Result<Vec<_>, _>>()?);
    }
    let (granted, membership) = granted_access(&grant_effects, request.now_ms.as_ref(), &request.lifecycle, &mut timeline)?;
    let held = sorted_unique(state.capabilities.iter().chain(granted.iter()).cloned().collect());
    let holds = held.iter().map(|access| {
        let until = timeline.sources.iter().filter(|source| &source.access_ref == access)
            .try_fold(f64::NEG_INFINITY, |latest, source| source.until.map(|until| latest.max(until)));
        json!({ "access_ref": access, "until_ms": time_value(until) })
    }).collect::<Vec<_>>();
    let next_change = timeline.changes.iter().copied().fold(None, |soonest: Option<f64>, time| Some(soonest.map_or(time, |soonest| soonest.min(time))));
    Ok(json!({
        "subject": buyer, "held_access_refs": held,
        "capabilities": state.capabilities, "granted_access_refs": granted,
        "limits": state.limits, "active_offers": state.active_offers,
        "episodes": state.episodes, "membership_revision_input": membership,
        "problems": request.problems,
        "holds": holds, "next_change_ms": time_value(next_change),
    }))
}

//! One test per behaviour in tools/paid-access/test/fold-behaviours.json (T1).
use paid_access::fold::{held_access, AccessRequest};
use serde_json::{Map, Value};

fn file() -> Value {
    serde_json::from_str(include_str!("../../test/fold-behaviours.json")).unwrap()
}

/// A case names a shared effect by name, or `{use, ...}` to change some of its
/// fields (material fields one by one), or gives the whole effect.
fn effect(file: &Value, given: &Value) -> Value {
    let named = |name: &Value| file["effects"][name.as_str().unwrap()].clone();
    match given {
        Value::String(_) => named(given),
        Value::Object(row) if row.contains_key("use") => {
            let mut base = named(&row["use"]);
            for (key, value) in row.iter().filter(|(key, _)| *key != "use") {
                if key == "material" {
                    for (field, value) in value.as_object().unwrap() { base["material"][field] = value.clone(); }
                } else { base[key] = value.clone(); }
            }
            base
        },
        _ => given.clone(),
    }
}

fn run(name: &str) {
    let file = file();
    let case = file["cases"].as_array().unwrap().iter().find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("no behaviour case {name}"));
    let mut input: Map<String, Value> = file["defaults"].as_object().unwrap().clone();
    for (key, value) in case["input"].as_object().unwrap() { input.insert(key.clone(), value.clone()); }
    let effects = input["effects"].as_array().unwrap().iter().map(|given| effect(&file, given)).collect();
    input.insert("effects".into(), Value::Array(effects));
    let request: AccessRequest = serde_json::from_value(Value::Object(input)).unwrap();
    let result = held_access(&request);
    if let Some(error) = case.get("error") {
        assert_eq!(result.expect_err(name).to_string(), error.as_str().unwrap(), "{name}");
        return;
    }
    let answer = result.unwrap_or_else(|error| panic!("{name}: {error}"));
    for (key, expected) in case.get("expect").and_then(Value::as_object).into_iter().flatten() {
        assert_eq!(&answer[key], expected, "{name}: {key}");
    }
    for expected in case.get("episodes_include").and_then(Value::as_array).into_iter().flatten() {
        let episode = answer["episodes"].as_array().unwrap().iter()
            .find(|episode| episode["episode_ref"] == expected["episode_ref"])
            .unwrap_or_else(|| panic!("{name}: no episode {}", expected["episode_ref"]));
        for (key, value) in expected.as_object().unwrap() { assert_eq!(&episode[key], value, "{name}: episode {key}"); }
    }
}

macro_rules! behaviours {
    ($($name:ident),* $(,)?) => {
        $( #[test] fn $name() { run(stringify!($name)); } )*
        #[test]
        fn every_behaviour_case_has_its_test() {
            let named = vec![$(stringify!($name)),*];
            let cases = file()["cases"].as_array().unwrap().iter()
                .map(|case| case["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
            assert_eq!(cases, named);
        }
    };
}

behaviours!(
    free_offer_is_held_by_everyone,
    purchase_gives_the_offers_access,
    unpaid_checkout_gives_nothing,
    trial_checkout_without_payment_gives_access,
    renewal_arriving_first_keeps_the_original_start,
    cancellation_ends_recurring_access,
    renewal_after_cancellation_reopens_access,
    refund_on_a_single_purchase_ends_it,
    cart_refund_equal_to_the_amount_paid_ends_every_line,
    cart_refund_above_the_amount_paid_ends_every_line,
    cart_partial_refund_keeps_every_line,
    cart_refund_in_another_currency_keeps_every_line,
    cart_explicit_full_reversal_ends_every_line,
    cart_cancellation_keeps_one_time_lines,
    item_full_reversal_survives_a_later_renewal,
    item_with_an_option_its_offer_never_sold_gives_nothing,
    purchase_without_an_item_key_keeps_its_offer_access_when_its_option_is_gone,
    timed_ref_is_held_inside_its_days,
    timed_ref_ends_at_start_plus_days_exclusive,
    timed_ref_is_withheld_before_its_start,
    timed_ref_is_withheld_without_a_clock,
    retired_option_keeps_the_days_it_was_sold_with,
    allowance_rows_of_active_offers_are_the_limits,
    an_active_offer_without_an_allowance_lifts_the_limit,
    lasting_manual_grant_is_held,
    manual_grant_for_someone_else_is_not_held,
    trial_pass_is_held_from_valid_from_inclusive,
    trial_pass_ends_at_expires_at_exclusive,
    timed_grant_is_withheld_before_valid_from,
    timed_grant_is_withheld_without_a_clock_while_a_lasting_one_is_held,
    malformed_grant_windows_fail_closed,
    revoke_ends_the_named_grant,
    refund_ends_the_named_grant,
    supersede_named_inside_a_grant_ends_the_earlier_grant,
    a_kind_outside_ends_access_kinds_does_not_end_a_grant,
    access_granted_false_ends_the_named_grant,
    conflicting_versions_of_one_grant_fail_closed,
    admitted_grants_join_when_included,
    admitted_grants_are_ignored_when_not_included,
    strict_scope_refuses_another_members_effect,
    another_members_purchase_never_gives_access,
    a_reversal_naming_only_the_provider_ends_the_buyers_purchase,
    lifecycle_without_transitions_is_refused,
    blank_subject_is_refused,
    lifecycle_without_its_kind_lists_is_refused,
    ends_access_kinds_is_read_from_the_lifecycle_row,
    a_full_refund_of_a_subscriptions_latest_payment_ends_it_now,
    a_partial_refund_of_a_subscription_payment_changes_nothing,
    a_full_refund_of_an_earlier_period_while_a_later_paid_one_runs_changes_nothing,
    a_full_refund_of_the_renewed_periods_payment_ends_it_now,
    a_refund_naming_no_payment_leaves_a_start_that_names_one,
);

//! Many results about files kept at once: the rows `record_file_results` (src/account_files/results.rs `put_result`) writes
//! for each result, made here for a whole list so they go into the person's rows through the store's own `add_new`
//! (src/store/mod.rs) in a few statements instead of a dozen dependent round trips a result.
//!
//! Why: one `record_file_results` call keeps at most `results.max_write` results and makes about four dependent store calls a
//! result (read, write the result, write its by-kind index, move the count). From a computer far from the person's database
//! (209 ms a round trip, Nov 19 2026) that is about 3.5 s a result through the engine's door (measured Dec 1 2026: 10 results
//! in 35.3 s), so a classification of every file (237,031 results) would take about ten days. The same rows added together
//! take seconds a thousand.
//!
//! The rows are the same rows, so every reader (`read_file_results`, `read_file_results_many`, `list_file_results`) finds them:
//! - `@account-files/results/<identity>` id = the kind: `{kind: files-result, identity, value, produced_by, value_identity,
//!   value_bytes, recorded_at}`.
//! - `@account-files/result-kinds/<kind>` id = the identity: `{kind: files-result-index, result_kind, value_identity, value_bytes}`.
//! - `@account-files/result-counts` id = the kind: its `n` is moved once by how many results were added (`count_change`).
//!
//! What differs from `record_file_results`, on purpose: a result the person already keeps for that identity and kind is left
//! as it is (`add_new` adds only rows the store does not hold, and never one somebody removed), so this keeps new results and
//! never replaces one; replacing goes through `record_file_results`. Each line is checked as `put_result` checks it (identity,
//! kind, value present and at most `results.max_value_bytes`), and a refused line is answered with its line number.

use super::{
    now_iso, release::is_identity, results::is_kind, settings::settings, RESULTS, RESULTS_BY_KIND, RESULT_COUNT_KIND, RESULT_INDEX_KIND,
    RESULT_KIND,
};
use content_crypto::advanced::blake3;
use serde_json::{json, Value};

/// The most characters kept of who produced a result, as `put_result` keeps them.
fn produced_by(item: &Value) -> Option<String> {
    item.get("produced_by").and_then(Value::as_str).map(|by| by.chars().take(settings().results.produced_by_chars).collect())
}

/// One result line made into its two rows, or why it is refused (the same words `put_result` answers).
pub fn rows_of_result(item: &Value) -> Result<[(String, String, Value); 2], &'static str> {
    let identity = item.get("identity").and_then(Value::as_str).unwrap_or_default();
    let kind = item.get("kind").and_then(Value::as_str).unwrap_or_default();
    if !is_identity(identity) {
        return Err("result_identity");
    }
    if !is_kind(kind) {
        return Err("result_kind");
    }
    let Some(value) = item.get("value") else { return Err("result_value_missing") };
    let kept = serde_json::to_string(value).map_err(|_| "result_value_missing")?;
    if kept.len() > settings().results.max_value_bytes {
        return Err("result_value_large");
    }
    let value_identity = format!("1f:{}", blake3::hash(kept.as_bytes()).to_hex());
    let record = json!({
        "kind": RESULT_KIND, "identity": identity, "value": value, "produced_by": produced_by(item),
        "value_identity": value_identity, "value_bytes": kept.len(), "recorded_at": now_iso(),
    });
    let index = json!({ "kind": RESULT_INDEX_KIND, "result_kind": kind, "value_identity": value_identity, "value_bytes": kept.len() });
    Ok([(format!("{RESULTS}{identity}"), kind.to_owned(), record), (format!("{RESULTS_BY_KIND}{kind}"), identity.to_owned(), index)])
}

/// The count row of a kind after `by` more results: `{kind: files-result-count, result_kind, n}`.
pub fn count_value(kind: &str, held: Option<&Value>, by: u64) -> Value {
    let n = held.and_then(|value| value.get("n")).and_then(Value::as_i64).unwrap_or(0) + by as i64;
    json!({ "kind": RESULT_COUNT_KIND, "result_kind": kind, "n": n })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "1f:5ada0e0b6bc0f496b64b32bf3ce92400b8561e45dc6f26165befe3e271333d45";

    #[test]
    fn a_result_makes_its_record_and_its_index_row_as_record_file_results_does() {
        let [record, index] = rows_of_result(&json!({"identity": ID, "kind": "placement", "value": {"owner": "a"}, "produced_by": "p"})).unwrap();
        assert_eq!((record.0.as_str(), record.1.as_str()), (format!("{RESULTS}{ID}").as_str(), "placement"));
        assert_eq!(record.2["kind"], RESULT_KIND);
        assert_eq!(record.2["value"], json!({"owner": "a"}));
        assert_eq!(record.2["value_identity"], format!("1f:{}", blake3::hash(br#"{"owner":"a"}"#).to_hex()));
        assert_eq!((index.0.as_str(), index.1.as_str()), (format!("{RESULTS_BY_KIND}placement").as_str(), ID));
        assert_eq!(index.2["value_identity"], record.2["value_identity"]);
    }

    #[test]
    fn a_bad_line_is_refused_with_the_words_put_result_uses() {
        assert_eq!(rows_of_result(&json!({"identity": "x", "kind": "placement", "value": 1})).err(), Some("result_identity"));
        assert_eq!(rows_of_result(&json!({"identity": ID, "kind": "Placement", "value": 1})).err(), Some("result_kind"));
        assert_eq!(rows_of_result(&json!({"identity": ID, "kind": "placement"})).err(), Some("result_value_missing"));
    }

    #[test]
    fn the_count_moves_by_what_was_added() {
        assert_eq!(count_value("placement", Some(&json!({"n": 20})), 5)["n"], 25);
        assert_eq!(count_value("placement", None, 3)["n"], 3);
    }
}

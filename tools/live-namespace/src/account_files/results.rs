//! What has been worked out about one file, kept next to the file in the person's own files: the port of old trillion's
//! results module (`resultsStore` and `handleResultsApi`, ports/account-files-results.json) into the account files' records.
//!
//! A recording's transcript, its summary, the facts measured from it: each is a result, keyed by the file's content
//! identity (`1f:` BLAKE3, or an alias such as the `12:` SHA-256 a drive store files it under) and a kind. The kind is
//! DATA the producer names (`transcript`, `summary`, `facts`, anything a later tool makes); nothing here lists kinds.
//! A result is written once and read by any AI or app the person lets in, so the work is never repeated for the same
//! bytes (old :1-7).
//!
//! Invariants (old :23-34):
//! - A person reads and writes only their own results: the records are in their own account files.
//! - Writing the same value again changes nothing, so copying existing work is safe to repeat.
//! - A read by any identity of a file also finds results recorded under its other identities (`family_of`: the file
//!   record and its aliases).
//! - No value is larger than `max_value_bytes`, and no page carries more than `page_bytes` of values.
//! - A merge changes the one result the file already has under any of its identities (never a second copy under
//!   another), written against the version it read, so two writers of different fields never undo each other: the
//!   second is refused with a conflict and merges again on what the first wrote.
//! - Writes of different files' results never touch the same row: a result is its file's own row and its own by-kind
//!   index row, keyed by (identity, kind). How many results a kind has is counted from the index rows when asked
//!   (`Rows::count_under`), never kept in a row every writer of the kind changes.
//! - A result is recorded, or refused with why; never left unknown when the store can be asked again. A write whose answer
//!   was lost is sent again as it was (the same request keys), and the store answers each row it wrote as written.
//!
//! Records (account = the person's account):
//! - `@account-files/results/<identity>` id = the result's kind, kind `files-result`: the value as JSON, its value
//!   identity (BLAKE3 of the value's JSON text), produced_by and recorded_at (the old results table's rows).
//! - `@account-files/result-kinds/<kind>` id = identity, kind `files-result-index`: the value identity and size, so one
//!   kind across every file is one walk in identity order (the old index by kind).
//!
//! How many results of each kind are kept (the old counts table) is the number of the kind's index rows, counted by the
//! database when `list_file_results` asks with no kind. Until Dec 2 2026 a row per kind (`@account-files/result-counts`)
//! held the count and every write of the kind changed it in the same transaction: every writer of a kind wrote the same
//! row, so writes of different files conflicted with each other (117 `sound-track` results written 16 at a time: 5 calls
//! refused namespace_conflict), and the one-at-a-time writes before 511f689a3 left it behind its rows (80 for 117 results).
//!
//! Dropped from the old file, by the rules: its tables, indexes and the search triggers and feed (the record store and
//! its own word index replace them; search is a tool's work); the timeline and `resultsWaiting` (the awareness
//! reading's feature), `arrivedFrom` (the organization feature's kind) and `carry` (the side-files feature); the slice
//! by slice streaming of a value out of a Durable Object's memory (a record store record is read whole and is at most
//! `max_value_bytes`), and `countStep`'s chunked recount (counts are kept from the first write here).

use super::{
    settings::{settings, word},
    text, now_iso, AccountFiles, AccountFilesError, Answer, ALIASES, FILES, RESULTS, RESULTS_BY_KIND, RESULT_INDEX_KIND, RESULT_KIND,
};
use crate::{
    store::{Mutation, Record, MAX_PAGE_ITEMS},
    refusal_cause::{Cause, CodedError},
};
use content_crypto::advanced::blake3;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeSet, HashMap},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

/// A result kind: lowercase letters, digits and hyphens, a letter first, at most 64 (old `KIND`).
pub fn is_kind(kind: &str) -> bool {
    let bytes = kind.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes.iter().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// A field one fields read names: lowercase letters, digits and underscores, a letter first, at most 64.
fn is_field(field: &str) -> bool {
    let bytes = field.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes.iter().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_')
}

fn results_scope(identity: &str) -> String {
    format!("{RESULTS}{identity}")
}
fn kind_scope(kind: &str) -> String {
    format!("{RESULTS_BY_KIND}{kind}")
}
fn value_identity(json: &str) -> String {
    format!("1f:{}", blake3::hash(json.as_bytes()).to_hex())
}

/// The reads each caller has open now (old :227-242 `admitted`): a read past
/// `reads_at_once_per_caller` is answered busy instead of queued; a read that never finishes stops counting after
/// `read_counts_for_ms`. One per process, keyed by the account and the caller the read names.
fn open_reads() -> &'static Mutex<HashMap<String, Vec<(u64, Instant)>>> {
    static OPEN: OnceLock<Mutex<HashMap<String, Vec<(u64, Instant)>>>> = OnceLock::new();
    OPEN.get_or_init(|| Mutex::new(HashMap::new()))
}

/// One open read: it stops counting when dropped.
pub struct OpenRead {
    key: String,
    id: u64,
}
impl Drop for OpenRead {
    fn drop(&mut self) {
        if let Ok(mut open) = open_reads().lock() {
            if let Some(reads) = open.get_mut(&self.key) {
                reads.retain(|(id, _)| *id != self.id);
                if reads.is_empty() {
                    open.remove(&self.key);
                }
            }
        }
    }
}

/// Admit one read of `caller` in `account`, or None when it already has its most reads open.
pub fn admit_read(account: &str, caller: Option<&str>) -> Option<OpenRead> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let results = &settings().results;
    let caller: String = caller.filter(|caller| !caller.is_empty()).unwrap_or("someone").chars().take(120).collect();
    let key = format!("{account}\0{caller}");
    let mut open = open_reads().lock().ok()?;
    let reads = open.entry(key.clone()).or_default();
    let lasting = Duration::from_millis(results.read_counts_for_ms);
    reads.retain(|(_, at)| at.elapsed() < lasting);
    if reads.len() >= results.reads_at_once_per_caller {
        return None;
    }
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    reads.push((id, Instant::now()));
    Some(OpenRead { key, id })
}

impl AccountFiles {
    /// One change's request key: what, which result, which value, at which version of its record and when.
    fn result_request(&self, what: &str, identity: &str, kind: &str, value_identity: &str, version: i64) -> String {
        blake3::hash(format!("{what}\0{identity}\0{kind}\0{value_identity}\0{version}\0{}", self.now_ms()).as_bytes()).to_hex().to_string()
    }

    /// Every identity a file is known by here (old `sameFile`, the store's `identitiesOf`).
    fn same_file(&self, identity: &str) -> Answer<Vec<String>> {
        Ok(self.family_of(identity)?.0)
    }

    /// The newest result of each kind a file has under any of its identities (of one kind, given `kind`)
    /// (old `newestOf`).
    pub(super) fn newest_of(&self, identity: &str, kind: Option<&str>) -> Answer<Vec<Record>> {
        if let Some(kind) = kind {
            return Ok(self.newest_of_many(&[identity], kind)?.into_iter().flatten().collect());
        }
        let mut newest: Vec<Record> = Vec::new();
        for known in self.same_file(identity)? {
            let found = self.store.list_page(&results_scope(&known), "", MAX_PAGE_ITEMS)?.items;
            for record in found {
                match newest.iter_mut().find(|kept| kept.id == record.id) {
                    Some(kept) if text(&kept.value, "recorded_at") < text(&record.value, "recorded_at") => *kept = record,
                    Some(_) => {}
                    None => newest.push(record),
                }
            }
        }
        newest.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(newest)
    }

    /// The newest result of `kind` under any identity of each of `identities` (old `newestOf` of one kind, for many files at once; the
    /// answer per identity is `newest_of`'s). The files of the identities are read in one batch, the aliases of those that are no file's
    /// own in one more, the files they name in one more, and every family's results of `kind` in one read across their scopes, so the
    /// store reads do not grow with the number of identities.
    pub(super) fn newest_of_many(&self, identities: &[&str], kind: &str) -> Answer<Vec<Option<Record>>> {
        let own = self.store.get_many(FILES, identities)?;
        let mut canonical: Vec<String> = identities.iter().map(|identity| (*identity).to_owned()).collect();
        let mut files: HashMap<String, Record> = HashMap::new();
        let mut unknown = Vec::new();
        for (n, (identity, record)) in identities.iter().zip(own).enumerate() {
            match record {
                Some(record) => {
                    files.insert((*identity).to_owned(), record);
                }
                None => unknown.push(n),
            }
        }
        if !unknown.is_empty() {
            let ids: Vec<&str> = unknown.iter().map(|&n| identities[n]).collect();
            for (&n, alias) in unknown.iter().zip(self.store.get_many(ALIASES, &ids)?) {
                if let Some(target) = alias.and_then(|alias| text(&alias.value, "identity").map(str::to_owned)) {
                    canonical[n] = target;
                }
            }
            let aimed: Vec<String> = unknown.iter().filter(|&&n| canonical[n] != identities[n]).map(|&n| canonical[n].clone()).collect::<BTreeSet<_>>().into_iter().collect();
            let aimed_refs: Vec<&str> = aimed.iter().map(String::as_str).collect();
            for (target, record) in aimed.iter().zip(self.store.get_many(FILES, &aimed_refs)?) {
                if let Some(record) = record {
                    files.insert(target.clone(), record);
                }
            }
        }
        // Each identity's family, in the order `family_of` gives it: the file's identity, then the file's own aliases.
        let mut families: Vec<Vec<String>> = Vec::with_capacity(identities.len());
        for (n, identity) in identities.iter().enumerate() {
            let mut family = vec![(*identity).to_owned()];
            if !family.contains(&canonical[n]) {
                family.insert(0, canonical[n].clone());
            }
            if let Some(aliases) = files.get(&canonical[n]).and_then(|file| file.value.get("aliases")).and_then(Value::as_array) {
                for alias in aliases {
                    let alias = alias.as_str().or_else(|| text(alias, "alias"));
                    if let Some(alias) = alias.filter(|alias| !family.iter().any(|known| known == alias)) {
                        family.push(alias.to_owned());
                    }
                }
            }
            families.push(family);
        }
        let scopes: Vec<String> = families.iter().flatten().map(|member| results_scope(member)).collect::<BTreeSet<_>>().into_iter().collect();
        let asked: Vec<(&str, &str)> = scopes.iter().map(|scope| (scope.as_str(), kind)).collect();
        let held: HashMap<&str, Record> = scopes.iter().map(String::as_str).zip(self.store.get_scoped(&asked)?)
            .filter_map(|(scope, record)| record.map(|record| (scope, record))).collect();
        Ok(families.iter().map(|family| {
            let mut newest: Option<&Record> = None;
            for member in family {
                if let Some(record) = held.get(results_scope(member).as_str()) {
                    newest = match newest {
                        Some(kept) if text(&kept.value, "recorded_at") < text(&record.value, "recorded_at") => Some(record),
                        Some(kept) => Some(kept),
                        None => Some(record),
                    };
                }
            }
            newest.cloned()
        }).collect())
    }

    /// A result as the operations answer it: its fields and its value.
    fn shown(record: &Record) -> Value {
        json!({
            "identity": record.value.get("identity"), "kind": record.id, "produced_by": record.value.get("produced_by"),
            "recorded_at": record.value.get("recorded_at"), "value": record.value.get("value"),
        })
    }

    /// `record_file_results`: keep results (old `put`, :284-315). Each is `{identity, kind, value, produced_by?, only_if_absent?}`;
    /// a refused item names its index and why, and the others are kept. Answers how many were recorded, how many were already
    /// kept as they are, and the refused.
    ///
    /// The items are written together (`write_results`): their rows are read in a few batched reads and every row they change
    /// goes in one transaction, so a call costs a few round trips however many results it keeps. A result named twice in one
    /// call is written in a later round (`rounds`), so the call's own order decides which value stays, as it did one at a time.
    /// Why: written one at a time, each result was four dependent reads and three transactions, each waiting its turn on the
    /// store's one change order row (src/store/mod.rs `next_order`). From this Mac (0.7 s a round trip to the person's database,
    /// 2 Dec 2026) one result took 20 to 31 s, so the 117 `sound-track` results of the transcription run went past the call's
    /// 110 s and every write was refused as `namespace_source_unavailable` (the call's time had ended, CallControl `check`).
    pub fn record_file_results(&mut self, items: &[Value]) -> Answer<Value> {
        if items.len() > settings().results.max_write {
            return Err(AccountFilesError::Invalid(word("result_write_list"), crate::cause!()));
        }
        let mut refused = Vec::new();
        let mut checked = Vec::with_capacity(items.len());
        for (index, item) in items.iter().enumerate() {
            match Checked::of(item) {
                Ok(result) => checked.push(Asked { index, result, expected: None }),
                Err(reason) => refused.push((index, reason)),
            }
        }
        let (mut recorded, mut unchanged) = (0u64, 0u64);
        for round in rounds(checked) {
            // A round the store did not write is refused item by item with why, so the answer names each result not kept and
            // keeps what earlier rounds of the call wrote.
            let outcomes = match self.write_results(&round) {
                Ok(outcomes) => outcomes,
                Err(error) => round.iter().map(|one| (one.index, Err(not_written(&error)))).collect(),
            };
            for (index, outcome) in outcomes {
                match outcome {
                    Ok(true) => recorded += 1,
                    Ok(false) => unchanged += 1,
                    Err(reason) => refused.push((index, reason)),
                }
            }
        }
        refused.sort_by_key(|(index, _)| *index);
        let refused: Vec<Value> =
            refused.iter().map(|(index, reason)| json!({ "index": index, "reason": reason.code, "cause": reason.cause().id() })).collect();
        Ok(json!({ "recorded": recorded, "unchanged": unchanged, "refused": refused }))
    }

    /// Keep each asked result: Ok(true) when written, Ok(false) when the same value was already kept, Err(why) when refused,
    /// answered with the asked index. No result is named twice (`rounds`). Every row the kept results change (each result and its
    /// by-kind index row) is written in one transaction (`Rows::mutate_many`), after the rows are read in one batched read (and,
    /// for `only_if_absent`, one family read per kind). A result that names the version it read (`expected`, a merge) is written
    /// against it, and a conflict is the caller's; the others are read and decided again when another writer changed one of
    /// their rows in between (compare-and-set: the same file's result written by two callers at once). A list sent and not
    /// answered (`OutcomeUnknown`), or not written (`Unavailable`), is sent again as it was, under the same request keys, so the
    /// store answers the rows it already wrote as written and writes the rest. Each is tried at most `results.write_tries` times
    /// in all, while the call's time lasts; then the store's last refusal is the answer.
    fn write_results(&mut self, asked: &[Asked]) -> Answer<Vec<(usize, Result<bool, CodedError<&'static str>>)>> {
        let merge = asked.iter().any(|one| one.expected.is_some());
        let tries = settings().results.write_tries;
        let (mut outcomes, mut changes) = self.result_changes(asked)?;
        let mut tried = 0;
        loop {
            if changes.is_empty() {
                return Ok(outcomes);
            }
            tried += 1;
            match self.mutate_many(&changes) {
                Ok(_) => return Ok(outcomes),
                Err(AccountFilesError::Records(crate::store::Error::Conflict(_), _)) if !merge && tried < tries => {
                    (outcomes, changes) = self.result_changes(asked)?;
                }
                Err(AccountFilesError::Records(crate::store::Error::OutcomeUnknown(_) | crate::store::Error::Unavailable(_), _))
                    if tried < tries && self.control.check().is_ok() => {}
                Err(error) => return Err(error),
            }
        }
    }

    /// What each asked result comes to, and the changes that keep the written ones, from one read of the rows they name.
    #[allow(clippy::type_complexity)]
    fn result_changes(&self, asked: &[Asked]) -> Answer<(Vec<(usize, Result<bool, CodedError<&'static str>>)>, Vec<(String, Mutation)>)> {
        // Every result's own row and its by-kind index row, in one read.
        let kinds: Vec<&str> = asked.iter().map(|one| one.result.kind.as_str()).collect::<BTreeSet<_>>().into_iter().collect();
        let scopes: Vec<(String, String)> = asked
            .iter()
            .flat_map(|one| [(results_scope(&one.result.identity), one.result.kind.clone()), (kind_scope(&one.result.kind), one.result.identity.clone())])
            .collect();
        let pairs: Vec<(&str, &str)> = scopes.iter().map(|(scope, id)| (scope.as_str(), id.as_str())).collect();
        let mut held = self.store.get_scoped(&pairs)?.into_iter();
        let mut rows: Vec<(Option<Record>, Option<Record>)> = Vec::with_capacity(asked.len());
        for _ in asked {
            rows.push((held.next().flatten(), held.next().flatten()));
        }
        // An `only_if_absent` result is judged by the newest result of its kind under any of its file's identities.
        let mut family: HashMap<(&str, &str), Option<Record>> = HashMap::new();
        for kind in &kinds {
            let identities: Vec<&str> = asked
                .iter()
                .filter(|one| one.result.only_if_absent && one.result.kind == *kind)
                .map(|one| one.result.identity.as_str())
                .collect();
            if !identities.is_empty() {
                for (identity, newest) in identities.iter().zip(self.newest_of_many(&identities, kind)?) {
                    family.insert((*identity, *kind), newest);
                }
            }
        }
        let mut outcomes = Vec::with_capacity(asked.len());
        let mut changes = Vec::new();
        for (one, (exact, index)) in asked.iter().zip(&rows) {
            let result = &one.result;
            let index_row = json!({ "kind": RESULT_INDEX_KIND, "result_kind": result.kind, "value_identity": result.value_identity, "value_bytes": result.value_bytes });
            let index_version = index.as_ref().map_or(-1, |record| record.version);
            let current = if result.only_if_absent { family.get(&(result.identity.as_str(), result.kind.as_str())).cloned().flatten() } else { exact.clone() };
            if current.as_ref().and_then(|current| text(&current.value, "value_identity")) == Some(result.value_identity.as_str()) {
                // Kept already. Its by-kind index row is written when it is missing or names another value: a result kept by the
                // one-at-a-time writes before 511f689a3 could lose it (Dec 2 2026: 18 of the 117 `sound-track` results had none),
                // and keeping the same result again puts it back.
                let indexed = index.as_ref().and_then(|index| text(&index.value, "value_identity")) == Some(result.value_identity.as_str());
                if exact.is_some() && !indexed {
                    let request = self.result_request("index", &result.identity, &result.kind, &result.value_identity, index_version);
                    changes.push((kind_scope(&result.kind), Mutation { id: result.identity.clone(), expected_version: index_version, request_key: request, deleted: false, value: index_row }));
                }
                outcomes.push((one.index, Ok(false)));
                continue;
            }
            if current.is_some() && result.only_if_absent {
                outcomes.push((one.index, Err(CodedError::new(word("result_already")))));
                continue;
            }
            // A row never written, or written and removed, is written at whatever version its tombstone holds (-1, src/store/many.rs).
            let version = one.expected.unwrap_or_else(|| exact.as_ref().map_or(-1, |record| record.version));
            let request = self.result_request("put", &result.identity, &result.kind, &result.value_identity, version);
            let record = json!({
                "kind": RESULT_KIND, "identity": result.identity, "value": result.value, "produced_by": result.produced_by,
                "value_identity": result.value_identity, "value_bytes": result.value_bytes, "recorded_at": now_iso(),
            });
            changes.push((results_scope(&result.identity), Mutation { id: result.kind.clone(), expected_version: version, request_key: request.clone(), deleted: false, value: record }));
            changes.push((kind_scope(&result.kind), Mutation { id: result.identity.clone(), expected_version: index_version, request_key: format!("{request}:index"), deleted: false, value: index_row }));
            outcomes.push((one.index, Ok(true)));
        }
        Ok((outcomes, changes))
    }

    /// `read_file_results`: every result of a file, the newest of each kind under any of its identities (of one kind,
    /// given `kind`) (old `readBody`).
    pub fn read_file_results(&self, identity: &str, kind: Option<&str>, caller: Option<&str>) -> Answer<Value> {
        if !super::release::is_identity(identity) {
            return Err(AccountFilesError::Invalid(word("result_identity"), crate::cause!()));
        }
        if kind.is_some_and(|kind| !is_kind(kind)) {
            return Err(AccountFilesError::Invalid(word("result_kind"), crate::cause!()));
        }
        let Some(_open) = admit_read(&self.account, caller) else { return Ok(busy(crate::cause!(caller_site: result_read_not_admitted))) };
        let identities = self.same_file(identity)?;
        let results: Vec<Value> = self.newest_of(identity, kind)?.iter().map(Self::shown).collect();
        Ok(json!({ "identity": identity, "identities": identities, "results": results }))
    }

    /// `read_file_result_fields`: only the named fields of a file's result of one kind, each null when it is not
    /// there (old `readFieldsBody`): a shared consumer gets only the fields its owner admits.
    pub fn read_file_result_fields(&self, identity: &str, kind: &str, fields: &[&str], caller: Option<&str>) -> Answer<Value> {
        if !super::release::is_identity(identity) {
            return Err(AccountFilesError::Invalid(word("result_identity"), crate::cause!()));
        }
        if !is_kind(kind) || fields.is_empty() || fields.len() > settings().results.fields_most || !fields.iter().all(|field| is_field(field)) {
            return Err(AccountFilesError::Invalid(word("result_fields"), crate::cause!()));
        }
        let Some(_open) = admit_read(&self.account, caller) else { return Ok(busy(crate::cause!(caller_site: result_read_not_admitted))) };
        let held = self.newest_of(identity, Some(kind))?.into_iter().next();
        let value = held.as_ref().and_then(|record| record.value.get("value"));
        let mut selected = Map::new();
        for field in fields {
            selected.insert((*field).to_owned(), value.and_then(|value| value.get(*field)).cloned().unwrap_or(Value::Null));
        }
        Ok(Value::Object(selected))
    }

    /// `list_file_results`: one kind across every file, in identity order: at most `limit` results and `page_bytes`
    /// of values a page (old `listBody`); `kind` absent answers how many results of each kind are kept (old `counts`).
    pub fn list_file_results(&self, kind: Option<&str>, after: Option<&str>, limit: Option<usize>, caller: Option<&str>) -> Answer<Value> {
        let limits = &settings().results;
        let Some(kind) = kind else {
            // Each kind's count is its index rows, counted by the database (`Rows::count_under`).
            let kinds: Map<String, Value> = self
                .store
                .count_under(RESULTS_BY_KIND)?
                .into_iter()
                .filter_map(|(scope, n)| scope.strip_prefix(RESULTS_BY_KIND).map(|kind| (kind.to_owned(), json!(n))))
                .collect();
            return Ok(json!({ "kinds": kinds }));
        };
        if !is_kind(kind) {
            return Err(AccountFilesError::Invalid(word("result_kind"), crate::cause!()));
        }
        let limit = limit.filter(|limit| *limit > 0).unwrap_or(limits.default_page_limit).min(limits.max_page_limit);
        let Some(_open) = admit_read(&self.account, caller) else { return Ok(busy(crate::cause!(caller_site: result_read_not_admitted))) };
        let page = self.store.list_page(&kind_scope(kind), after.unwrap_or(""), limit)?;
        let mut results = Vec::new();
        let mut bytes = 0usize;
        let mut cut = false;
        for index in &page.items {
            let size = index.value.get("value_bytes").and_then(Value::as_u64).unwrap_or(0) as usize;
            if !results.is_empty() && bytes + size > limits.page_bytes {
                cut = true;
                break;
            }
            let Some(record) = self.get(&results_scope(&index.id), kind)? else { continue };
            bytes += size;
            let mut shown = Self::shown(&record);
            shown["identity"] = json!(index.id);
            results.push(shown);
        }
        let next_after = if cut || page.next.is_some() { results.last().and_then(|row| row["identity"].as_str()).map(str::to_owned) } else { None };
        Ok(json!({ "kind": kind, "results": results, "next_after": next_after }))
    }

    /// `read_file_results_many`: one kind's value for each of several files, by any of their identities:
    /// `{identity asked: value}` (old `manyBody`). An identity with no result, or not an identity, is left out.
    pub fn read_file_results_many(&self, identities: &[&str], kind: &str, caller: Option<&str>) -> Answer<Value> {
        if identities.len() > settings().results.max_many || !is_kind(kind) {
            return Err(AccountFilesError::Invalid(word("result_many"), crate::cause!()));
        }
        let Some(_open) = admit_read(&self.account, caller) else { return Ok(busy(crate::cause!(caller_site: result_read_not_admitted))) };
        let valid: Vec<&str> = identities.iter().copied().filter(|identity| super::release::is_identity(identity)).collect();
        let mut found = Map::new();
        for (identity, record) in valid.iter().zip(self.newest_of_many(&valid, kind)?) {
            if let Some(record) = record {
                found.insert((*identity).to_owned(), record.value.get("value").cloned().unwrap_or(Value::Null));
            }
        }
        Ok(json!({ "kind": kind, "results": found }))
    }

    /// `merge_file_result`: change only the fields `patch` names in the file's result of `kind`, kept under whichever
    /// of the file's identities already holds it; null takes a field away; `only_if_empty` fills only fields that are
    /// empty now (old `merge`, :421-437).
    pub fn merge_file_result(&mut self, identity: &str, kind: &str, patch: &Value, produced_by: Option<&str>, only_if_empty: bool) -> Answer<Value> {
        if !super::release::is_identity(identity) {
            return Err(AccountFilesError::Invalid(word("result_identity"), crate::cause!()));
        }
        if !is_kind(kind) {
            return Err(AccountFilesError::Invalid(word("result_kind"), crate::cause!()));
        }
        let Some(patch) = patch.as_object() else { return Err(AccountFilesError::Invalid(word("result_patch"), crate::cause!())) };
        let held = self.newest_of(identity, Some(kind))?.into_iter().next();
        let kept_under = held.as_ref().and_then(|record| text(&record.value, "identity")).unwrap_or(identity).to_owned();
        let before = held.as_ref().and_then(|record| record.value.get("value")).cloned().unwrap_or_else(|| json!({}));
        let Some(mut value) = before.as_object().cloned() else { return Err(AccountFilesError::Invalid(word("result_not_object"), crate::cause!())) };
        for (field, next) in patch {
            let empty = match value.get(field) {
                None | Some(Value::Null) => true,
                Some(Value::String(text)) => text.is_empty(),
                Some(Value::Array(items)) => items.is_empty(),
                Some(_) => false,
            };
            if only_if_empty && !empty {
                continue;
            }
            if next.is_null() {
                value.remove(field);
            } else {
                value.insert(field.clone(), next.clone());
            }
        }
        let value = Value::Object(value);
        let item = json!({ "identity": kept_under, "kind": kind, "value": value, "produced_by": produced_by });
        let result = Checked::of(&item).map_err(|reason| AccountFilesError::Invalid(reason.code, reason.cause()))?;
        let expected = held.as_ref().map(|record| record.version);
        let changed = match self.write_results(&[Asked { index: 0, result, expected }])?.pop() {
            Some((_, Ok(changed))) => changed,
            Some((_, Err(reason))) => return Err(AccountFilesError::Invalid(reason.code, reason.cause())),
            None => return Err(AccountFilesError::Invalid(word("result_write_list"), crate::cause!())),
        };
        Ok(json!({ "identity": identity, "kept_under": kept_under, "kind": kind, "value": value, "changed": changed }))
    }

    /// `remove_file_result`: forget one kind of result recorded under exactly this identity (old `remove`).
    pub fn remove_file_result(&mut self, identity: &str, kind: &str) -> Answer<Value> {
        if !super::release::is_identity(identity) {
            return Err(AccountFilesError::Invalid(word("result_identity"), crate::cause!()));
        }
        if !is_kind(kind) {
            return Err(AccountFilesError::Invalid(word("result_kind"), crate::cause!()));
        }
        let scope = results_scope(identity);
        let Some(current) = self.get(&scope, kind)? else { return Ok(json!({ "removed": 0 })) };
        let request = self.result_request("remove", identity, kind, text(&current.value, "value_identity").unwrap_or_default(), current.version);
        // The result and its index row go together, or neither does.
        let mut changes = vec![(scope, Mutation { id: kind.to_owned(), expected_version: current.version, request_key: request.clone(), deleted: true, value: Value::Null })];
        if let Some(index) = self.get(&kind_scope(kind), identity)? {
            changes.push((kind_scope(kind), Mutation { id: identity.to_owned(), expected_version: index.version, request_key: format!("{request}:index"), deleted: true, value: Value::Null }));
        }
        self.mutate_many(&changes)?;
        Ok(json!({ "removed": 1 }))
    }
}

/// One result a write keeps, checked as every write checks it (`Checked::of`).
struct Checked {
    identity: String,
    kind: String,
    value: Value,
    value_identity: String,
    value_bytes: usize,
    produced_by: Option<String>,
    only_if_absent: bool,
}
impl Checked {
    /// The result `item` names, or why it is refused: its identity, its kind, a value present and at most
    /// `results.max_value_bytes`, and `only_if_absent` a flag when it is there.
    fn of(item: &Value) -> Result<Self, CodedError<&'static str>> {
        let limits = &settings().results;
        let identity = text(item, "identity").unwrap_or_default();
        let kind = text(item, "kind").unwrap_or_default();
        if !super::release::is_identity(identity) {
            return Err(CodedError::new(word("result_identity")));
        }
        if !is_kind(kind) {
            return Err(CodedError::new(word("result_kind")));
        }
        let Some(value) = item.get("value") else { return Err(CodedError::new(word("result_value_missing"))) };
        let kept = serde_json::to_string(value).map_err(|_| CodedError::new(word("result_value_missing")))?;
        if kept.len() > limits.max_value_bytes {
            return Err(CodedError::new(word("result_value_large")));
        }
        let only_if_absent = match item.get("only_if_absent") {
            None => false,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => return Err(CodedError::new(word("result_only_if_absent"))),
        };
        Ok(Self {
            identity: identity.to_owned(),
            kind: kind.to_owned(),
            value: value.clone(),
            value_identity: value_identity(&kept),
            value_bytes: kept.len(),
            produced_by: text(item, "produced_by").map(|by| by.chars().take(limits.produced_by_chars).collect()),
            only_if_absent,
        })
    }
}

/// One result of a write, its index in the call, and the version of its row it was read at, when it names one (a merge).
struct Asked {
    index: usize,
    result: Checked,
    expected: Option<i64>,
}

/// The asked results in rounds, each naming a file's result of one kind at most once, in the order asked: a result named again
/// goes in the round after the one that last named it, so a later item of the call is written after an earlier one.
fn rounds(asked: Vec<Asked>) -> Vec<Vec<Asked>> {
    let mut last_round: HashMap<(String, String), usize> = HashMap::new();
    let mut rounds: Vec<Vec<Asked>> = Vec::new();
    for one in asked {
        let key = (one.result.identity.clone(), one.result.kind.clone());
        let round = last_round.get(&key).map_or(0, |round| round + 1);
        last_round.insert(key, round);
        if rounds.len() <= round {
            rounds.push(Vec::new());
        }
        rounds[round].push(one);
    }
    rounds
}

/// Why a result the store did not write is refused, with the store's own cause: another writer kept changing its rows, it was
/// sent and no answer came back however often it was asked, or the store refused it.
fn not_written(error: &AccountFilesError) -> CodedError<&'static str> {
    let code = match error {
        AccountFilesError::Records(crate::store::Error::Conflict(_), _) => word("result_conflict"),
        AccountFilesError::Records(crate::store::Error::OutcomeUnknown(_), _) => word("result_outcome_unknown"),
        _ => word("result_not_written"),
    };
    CodedError::with_cause(code, error.cause())
}

/// The answer to a read past the caller's most open reads (old `answerStream` 429).
fn busy(cause: Cause) -> Value {
    json!({ "busy": true, "error": word("result_busy"), "cause": cause.id(), "retry_after_seconds": 1 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_and_fields_are_bounded_lowercase_names() {
        assert!(is_kind("transcript") && is_kind("facts-2"));
        assert!(!is_kind("") && !is_kind("Transcript") && !is_kind("2facts") && !is_kind(&"a".repeat(65)) && !is_kind("a_b"));
        assert!(is_field("original_name") && !is_field("Name") && !is_field("a-b"));
    }

    #[test]
    fn a_caller_has_at_most_its_reads_open_at_once_and_a_finished_read_frees_its_turn() {
        let most = settings().results.reads_at_once_per_caller;
        let open: Vec<OpenRead> = (0..most).map(|_| admit_read("account-reads", Some("app")).unwrap()).collect();
        assert!(admit_read("account-reads", Some("app")).is_none(), "past the most reads, the read is busy");
        assert!(admit_read("account-reads", Some("other app")).is_some(), "another caller is not held back");
        drop(open);
        assert!(admit_read("account-reads", Some("app")).is_some());
    }
}

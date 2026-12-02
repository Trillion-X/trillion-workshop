//! The store's one way to write: a list of changes made in one transaction, or none of them, in two round trips however many
//! there are (`mutate` is a list of one).
//!
//! Why: every change takes the store's one change order row (`ns_order`) and holds it until its commit, so changes from every
//! process commit in order (src/store/mod.rs). Held across round trips to a computer far from the database, that row made every
//! writer of every process wait in one line: measured Dec 1 2026 from the Mac to the person's database, 5 renames one after
//! another took 4 to 7 s each and 4 at once took 40 s each, waiting on the order row; on Dec 2 2026, 117 results written 16 at a
//! time were refused (namespace_conflict and namespace_source_unavailable), and one change whose caller stalled kept the row
//! from 12:44 to 12:54 PM CST while about 30 sessions waited behind it. So a list costs two round trips:
//! 1. its reads: every row, tombstone and scope stamp the list names, with `BEGIN` (and the transaction's bounds) in front;
//! 2. its writes and commit: the change order's numbers (`ns_order`), every write, every scope's stamp, the `NOTIFY` and the
//!    `COMMIT` go together (src/store/link.rs `defer`, `commit_with`). The rows' `changed` and minted numbers are written as the
//!    database's own `(SELECT last FROM ns_order WHERE one = 1) - n` (`ORDER_LESS`), so nothing waits for the number to come back
//!    before the writes are sent, and the order row is held only while the database runs the last round trip's statements.
//!
//! Each change is judged as one change is: the version it names must be the version held (0 for a row that never was, the
//! tombstone's version for a row that was removed), a delete names no value and a row that is not there is not deleted, a row
//! whose new value equals its value is left as it is, a changed row keeps its minted value, and a new row without one gets its
//! change order. A change may name `expected_version` -1 for a new row: it is written at whatever version the row's tombstone
//! holds (as a write that read the tombstone first would name it), and refused when the row is there. If any change of the list
//! is refused, nothing of the list is written and the answer names the first refused. The same (scope, id) named twice in one
//! list is refused: the list is changes to distinct rows.
//!
//! A change sent again under the request key of its row's last change answers that change again and writes nothing (the same
//! key with another change is a conflict). So a list whose answer was lost (`OutcomeUnknown`: the commit was sent and no answer
//! came) is sent again as it was, and the store says what happened: each row it wrote answers as written, and a list that never
//! committed is written now.

use super::{declared, unavailable, Cell, Change, Error, Mutation, Record, SqlStore, Tx, MAX_RECORD_BYTES};
use crate::store::link::Dialect;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// How many rows one read statement names.
const PAIRS_AT_ONCE: usize = 200;

/// A written row's change order, as the database computes it in the transaction that took it: the order row's number after this
/// list took its numbers, less the bound count of numbers taken after this row's.
const ORDER_LESS: &str = "((SELECT last FROM ns_order WHERE one = 1) - ?)";

/// A row as the list read it: the record, and the request key and change identity of its last change.
type Held = (Record, Option<String>, Option<String>);
/// A tombstone as the list read it: its version, the request key and change identity of the change that removed the row, and
/// its change order.
type Tombstone = (i64, Option<String>, Option<String>, i64);

/// One change of the list, judged.
struct Planned<'a> {
    scope: &'a str,
    input: &'a Mutation,
    value: Value,
    current: Option<Record>,
    /// The version the row has after this change (the version held, when it writes nothing).
    version: i64,
    /// What the change does: writes, leaves the row as it is, or answers the row's last change again.
    does: Does,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Does {
    Write,
    Nothing,
    /// The change is its row's last change, sent again under the same request key: answered as it was, written again never.
    Replay { deleted: bool, changed: i64 },
}

impl SqlStore {
    /// Make every change of `changes` (scope, change) in one transaction; answers each change's outcome in the same order
    /// (`Rows::mutate_many`).
    pub(super) fn change_many(&self, changes: &[(String, Mutation)]) -> Result<Vec<Change>, Error> {
        if changes.is_empty() {
            return Ok(Vec::new());
        }
        let mut seen = BTreeSet::new();
        for (scope, input) in changes {
            if input.id.is_empty() {
                return Err(Error::Invalid("a record has an id", crate::cause!()));
            }
            if !seen.insert((scope.as_str(), input.id.as_str())) {
                return Err(Error::Invalid("a list of changes names each row once", crate::cause!()));
            }
            if input.deleted && !input.value.is_null() {
                return Err(Error::Invalid("a delete must not include a new value", crate::cause!()));
            }
        }
        self.transaction(|tx| Self::change_many_in(tx, changes))
    }

    /// Read every row, tombstone and scope stamp the list names, all in one round trip (the transaction's `BEGIN` goes with it).
    #[allow(clippy::type_complexity)]
    fn read_for_changes(
        tx: &mut Tx<'_>,
        changes: &[(String, Mutation)],
    ) -> Result<(BTreeMap<(String, String), Held>, BTreeMap<(String, String), Tombstone>, BTreeMap<String, i64>), Error> {
        let lock = tx.dialect().lock_read();
        let mut groups: BTreeMap<String, (Option<&'static super::DeclaredTable>, Vec<(&str, &str)>)> = BTreeMap::new();
        for (scope, input) in changes {
            let table = Self::table_of(scope);
            let name = table.map_or_else(|| declared().generic.clone(), |table| table.table.clone());
            groups.entry(name).or_insert_with(|| (table, Vec::new())).1.push((scope.as_str(), input.id.as_str()));
        }
        enum Kind {
            Rows(Option<&'static super::DeclaredTable>),
            Gone,
            Stamps,
        }
        let mut statements: Vec<(String, Vec<Cell>, Kind)> = Vec::new();
        for (name, (table, pairs)) in &groups {
            let columns = match table {
                Some(table) => format!("scope, {}", table.selected()),
                None => "scope, id, version, request_key, request_identity, value, changed".to_owned(),
            };
            for batch in pairs.chunks(PAIRS_AT_ONCE) {
                // (scope, id) IN (VALUES ...) is answered from the (scope, id) key, as `get_scoped` reads.
                let marks = vec!["(?, ?)"; batch.len()].join(", ");
                let params: Vec<Cell> = batch.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect();
                statements.push((format!("SELECT {columns} FROM {name} WHERE (scope, id) IN (VALUES {marks}){lock}"), params, Kind::Rows(*table)));
            }
        }
        let all: Vec<(&str, &str)> = changes.iter().map(|(scope, input)| (scope.as_str(), input.id.as_str())).collect();
        for batch in all.chunks(PAIRS_AT_ONCE) {
            let marks = vec!["(?, ?)"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect();
            statements.push((format!("SELECT scope, id, version, request_key, request_identity, changed FROM ns_gone WHERE (scope, id) IN (VALUES {marks}){lock}"), params, Kind::Gone));
        }
        let scopes: Vec<&str> = changes.iter().map(|(scope, _)| scope.as_str()).collect::<BTreeSet<_>>().into_iter().collect();
        for batch in scopes.chunks(PAIRS_AT_ONCE) {
            let marks = vec!["?"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().map(|scope| Cell::text(scope)).collect();
            statements.push((format!("SELECT scope, stamp FROM ns_stamp WHERE scope IN ({marks})"), params, Kind::Stamps));
        }
        let asked: Vec<(&str, &[Cell])> = statements.iter().map(|(sql, params, _)| (sql.as_str(), &params[..])).collect();
        let answers = tx.query_together(&asked)?;
        let (mut held, mut gone, mut stamps) = (BTreeMap::new(), BTreeMap::new(), BTreeMap::new());
        for ((_, _, kind), rows) in statements.iter().zip(answers) {
            for cells in rows {
                let scope = cells[0].as_text().ok_or(crate::cause!(Error::Unavailable))?;
                match kind {
                    Kind::Rows(table) => {
                        let row = match table {
                            Some(table) => Self::record(table, &cells[1..])?,
                            None => Self::generic_record(&cells[1..])?,
                        };
                        held.insert((scope, row.0.id.clone()), row);
                    }
                    Kind::Gone => {
                        let id = cells[1].as_text().ok_or(crate::cause!(Error::Unavailable))?;
                        gone.insert((scope, id), (cells[2].as_int().unwrap_or(0), cells[3].as_text(), cells[4].as_text(), cells[5].as_int().unwrap_or(0)));
                    }
                    Kind::Stamps => {
                        stamps.insert(scope, cells[1].as_int().unwrap_or(0));
                    }
                }
            }
        }
        Ok((held, gone, stamps))
    }

    fn change_many_in(tx: &mut Tx<'_>, changes: &[(String, Mutation)]) -> Result<Vec<Change>, Error> {
        let (held, gone, mut stamps) = Self::read_for_changes(tx, changes)?;
        // Judge every change before any is written.
        let mut planned = Vec::with_capacity(changes.len());
        for (scope, input) in changes {
            let key = (scope.clone(), input.id.clone());
            let current = held.get(&key);
            let tombstone = if current.is_none() { gone.get(&key) } else { None };
            let held_version = current.map(|(record, _, _)| record.version).or(tombstone.map(|gone| gone.0)).unwrap_or(0);
            let (last_key, last_identity) = match (current, tombstone) {
                (Some((_, key, identity)), _) => (key.as_deref(), identity.as_deref()),
                (None, Some((_, key, identity, _))) => (key.as_deref(), identity.as_deref()),
                (None, None) => (None, None),
            };
            let current = current.map(|(record, _, _)| record.clone());
            // The change sent again under its row's last request key answers that change again.
            if held_version > 0 && last_key == Some(input.request_key.as_str()) {
                if last_identity != Some(Self::identity_of(input).as_str()) {
                    return Err(crate::cause!(Error::Conflict));
                }
                let changed = current.as_ref().map(|record| record.changed).or(tombstone.map(|gone| gone.3)).unwrap_or(0);
                let value = current.as_ref().map_or(Value::Null, |record| record.value.clone());
                planned.push(Planned { scope, input, value, does: Does::Replay { deleted: current.is_none(), changed }, current, version: held_version });
                continue;
            }
            let expected = if input.expected_version == -1 && current.is_none() && !input.deleted { held_version } else { input.expected_version };
            if expected != held_version || (current.is_none() && input.deleted) {
                return Err(crate::cause!(Error::Conflict));
            }
            let minted = Self::table_of(scope).and_then(|table| table.minted.as_deref());
            let mut value = input.value.clone();
            if let (Some(field), Some(record), Some(fields)) = (minted, current.as_ref(), value.as_object_mut()) {
                if fields.get(field).is_none_or(Value::is_null) {
                    if let Some(kept) = record.value.get(field).filter(|kept| !kept.is_null()) {
                        fields.insert(field.to_owned(), kept.clone());
                    }
                }
            }
            let writes = input.deleted || current.as_ref().is_none_or(|record| record.value != value);
            if writes && !input.deleted && serde_json::to_vec(&value).map_err(unavailable)?.len() > MAX_RECORD_BYTES {
                return Err(Error::Invalid("a record is at most one mebibyte", crate::cause!()));
            }
            let (does, version) = if writes { (Does::Write, held_version + 1) } else { (Does::Nothing, held_version) };
            planned.push(Planned { scope, input, value, current, version, does });
        }
        let count = planned.iter().filter(|plan| plan.does == Does::Write).count() as i64;
        if count == 0 {
            return Ok(planned.into_iter().map(|plan| Self::unwritten(plan, &stamps)).collect());
        }
        // The change order's numbers, taken first in the last round trip; each written row's number is `ORDER_LESS` of how many
        // numbers were taken after it.
        tx.defer(
            "INSERT INTO ns_order (one, last) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET last = ns_order.last + ? RETURNING last",
            &[Cell::int(count), Cell::int(count)],
        )?;
        let mut taken = 0i64;
        let mut cleared: Vec<(String, String)> = Vec::new(); // every written row: its tombstone goes
        let mut removed: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new(); // table -> rows taken out (deleted or rewritten)
        let mut tombstones: Vec<Vec<Cell>> = Vec::new();
        // table -> its declared table, and each new row's cells with the place of its minted column when the store fills it.
        #[allow(clippy::type_complexity)]
        let mut inserted: BTreeMap<String, (Option<&'static super::DeclaredTable>, Vec<(Vec<Cell>, Option<usize>)>)> = BTreeMap::new();
        let mut scopes = BTreeSet::new();
        let mut written_at: Vec<Option<i64>> = Vec::with_capacity(planned.len()); // each change: numbers taken after it, when it writes
        for plan in &planned {
            if plan.does != Does::Write {
                written_at.push(None);
                continue;
            }
            taken += 1;
            let after = count - taken;
            written_at.push(Some(after));
            let (scope, input) = (plan.scope, plan.input);
            let table = Self::table_of(scope);
            let name = table.map_or_else(|| declared().generic.clone(), |table| table.table.clone());
            cleared.push((scope.to_owned(), input.id.clone()));
            if input.deleted || plan.current.is_some() {
                removed.entry(name.clone()).or_default().push((scope.to_owned(), input.id.clone()));
            }
            let identity = Self::identity_of(input);
            let request = [Cell::text(scope), Cell::text(&input.id), Cell::int(plan.version), Cell::text(&input.request_key), Cell::text(&identity)];
            if input.deleted {
                let minted = table.and_then(|table| table.minted.as_deref());
                let kept = minted.and_then(|field| plan.current.as_ref().and_then(|record| record.value.get(field)).and_then(Value::as_i64));
                let mut cells = request.to_vec();
                cells.extend([Cell::Int(kept), Cell::int(after)]);
                tombstones.push(cells);
            } else {
                let mut cells = request.to_vec();
                // A new row's minted column, when its value carries none, is its change order (`ORDER_LESS`).
                let mut filled = None;
                match table {
                    Some(table) => {
                        let column_cells = Self::cells_of(table, &plan.value)?;
                        if let Some(at) = table.minted.as_deref().and_then(|field| table.columns.iter().position(|column| column.name == field)) {
                            if matches!(column_cells[at], Cell::Int(None)) {
                                filled = Some(cells.len() + at);
                            }
                        }
                        cells.extend(column_cells);
                    }
                    None => cells.push(Cell::text(&serde_json::to_string(&plan.value).map_err(unavailable)?)),
                }
                if let Some(at) = filled {
                    cells[at] = Cell::int(after);
                }
                cells.push(Cell::int(after));
                inserted.entry(name).or_insert_with(|| (table, Vec::new())).1.push((cells, filled));
            }
            scopes.insert(scope.to_owned());
        }
        let keyed = |rows: &[(String, String)]| -> (String, Vec<Cell>) {
            (vec!["(?, ?)"; rows.len()].join(", "), rows.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect())
        };
        for batch in cleared.chunks(PAIRS_AT_ONCE) {
            let (marks, params) = keyed(batch);
            tx.defer(&format!("DELETE FROM ns_gone WHERE (scope, id) IN (VALUES {marks})"), &params)?;
        }
        for (name, rows) in &removed {
            for batch in rows.chunks(PAIRS_AT_ONCE) {
                let (marks, params) = keyed(batch);
                tx.defer(&format!("DELETE FROM {name} WHERE (scope, id) IN (VALUES {marks})"), &params)?;
            }
        }
        for batch in tombstones.chunks(PAIRS_AT_ONCE) {
            let marks = vec![format!("(?, ?, ?, ?, ?, ?, {ORDER_LESS})"); batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().flatten().cloned().collect();
            tx.defer(&format!("INSERT INTO ns_gone (scope, id, version, request_key, request_identity, minted, changed) VALUES {marks}"), &params)?;
        }
        for (name, (table, rows)) in &inserted {
            let columns = match table {
                Some(table) => format!("{}, extra", table.column_list()),
                None => "value".to_owned(),
            };
            for batch in rows.chunks(PAIRS_AT_ONCE) {
                let tuples: Vec<String> = batch
                    .iter()
                    .map(|(cells, filled)| {
                        let last = cells.len() - 1;
                        let marks: Vec<&str> = (0..cells.len()).map(|at| if at == last || Some(at) == *filled { ORDER_LESS } else { "?" }).collect();
                        format!("({})", marks.join(", "))
                    })
                    .collect();
                let params: Vec<Cell> = batch.iter().flat_map(|(cells, _)| cells.iter().cloned()).collect();
                tx.defer(&format!("INSERT INTO {name} (scope, id, version, request_key, request_identity, {columns}, changed) VALUES {}", tuples.join(", ")), &params)?;
            }
        }
        if tx.dialect() == Dialect::Postgres {
            tx.defer_plain(&format!("NOTIFY {}", super::CHANNEL))?;
        }
        // Every changed scope's stamp moves once; the order row's number and the stamps come back with the commit.
        let scopes: Vec<String> = scopes.into_iter().collect();
        let stamped: Vec<(String, Vec<Cell>)> = scopes
            .chunks(PAIRS_AT_ONCE)
            .map(|batch| {
                let tuples = vec!["(?, 1)"; batch.len()].join(", ");
                let params: Vec<Cell> = batch.iter().map(|scope| Cell::text(scope)).collect();
                (format!("INSERT INTO ns_stamp (scope, stamp) VALUES {tuples} ON CONFLICT (scope) DO UPDATE SET stamp = ns_stamp.stamp + 1 RETURNING scope, stamp"), params)
            })
            .collect();
        let mut asked: Vec<(&str, &[Cell])> = vec![("SELECT last FROM ns_order WHERE one = 1", &[])];
        asked.extend(stamped.iter().map(|(sql, params)| (sql.as_str(), &params[..])));
        let mut answers = tx.commit_with(&asked)?.into_iter();
        let last = answers.next().and_then(|rows| rows.first().and_then(|cells| cells[0].as_int())).ok_or(crate::cause!(Error::Unavailable))?;
        for cells in answers.flatten() {
            if let (Some(scope), Some(stamp)) = (cells[0].as_text(), cells[1].as_int()) {
                stamps.insert(scope, stamp);
            }
        }
        Ok(planned
            .into_iter()
            .zip(written_at)
            .map(|(plan, after)| match after {
                None => Self::unwritten(plan, &stamps),
                Some(after) => {
                    let changed = last - after;
                    let Planned { scope, input, mut value, version, .. } = plan;
                    let minted = Self::table_of(scope).and_then(|table| table.minted.as_deref());
                    if let (Some(field), Some(fields)) = (minted, value.as_object_mut()) {
                        if !input.deleted && fields.get(field).is_none_or(Value::is_null) {
                            fields.insert(field.to_owned(), Value::from(changed));
                        }
                    }
                    let sequence = stamps.get(scope).copied().unwrap_or(0);
                    Change { sequence, changed, id: input.id.clone(), version, deleted: input.deleted, value: (!input.deleted).then_some(value) }
                }
            })
            .collect())
    }

    /// The answer of a change that wrote nothing: the row as it is (left as it was, or its last change answered again).
    fn unwritten(plan: Planned<'_>, stamps: &BTreeMap<String, i64>) -> Change {
        let sequence = stamps.get(plan.scope).copied().unwrap_or(0);
        match plan.does {
            Does::Replay { deleted, changed } => {
                Change { sequence, changed, id: plan.input.id.clone(), version: plan.version, deleted, value: (!deleted).then_some(plan.value) }
            }
            _ => Change {
                sequence,
                changed: plan.current.as_ref().map_or(0, |record| record.changed),
                id: plan.input.id.clone(),
                version: plan.version,
                deleted: false,
                value: Some(plan.value),
            },
        }
    }
}

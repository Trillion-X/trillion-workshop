//! Many changes in one transaction, in a few round trips: the same changes `mutate` makes one at a time (src/store/mod.rs
//! `change`), for a list of rows that are changed together, such as a rename of many names (src/account_files/move_many.rs).
//!
//! Why: every `mutate` is its own transaction, and each takes the store's one change order row (`ns_order`) for the rest of that
//! transaction, so changes from every process commit in order. From a computer far from the database each change holds that
//! row for three or four round trips, and a rename is four changes, so renames from anywhere go one at a time at about 4 s each
//! (measured Dec 1 2026 from the Mac to the person's database: 5 renames one after another in 4 to 7 s each; 4 at once took
//! 40 s each, waiting on the order row). Here every row and tombstone the list names is read in one round trip, the change
//! orders the list needs are taken in one statement, the writes go as a few statements of many rows each (a direct connection
//! waits for each statement, so one statement a row would cost a round trip a row), and the commit is the last round trip.
//!
//! Each change is judged as `change` judges it: the version it names must be the version held (0 for a row that never was, the
//! tombstone's version for a row that was removed), a delete names no value and a row that is not there is not deleted, a row
//! whose new value equals its value is left as it is, a changed row keeps its minted value, and a new row without one gets its
//! change order. If any change of the list is refused, nothing of the list is written and the answer names the first refused.
//! The same (scope, id) named twice in one list is refused: the list is changes to distinct rows. A change may name
//! `expected_version` -1 for a new row: it is written at whatever version the row's tombstone holds (as a write that read the
//! tombstone first would name it), and refused when the row is there.

use super::{declared, unavailable, Cell, Change, Error, Mutation, SqlStore, MAX_RECORD_BYTES};
use crate::store::link::Dialect;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// How many rows one read statement names.
const PAIRS_AT_ONCE: usize = 200;

impl SqlStore {
    /// Make every change of `changes` (scope, change) in one transaction; answers each change's outcome in the same order
    /// (`Rows::mutate_many`).
    pub(super) fn change_many(&self, changes: &[(String, Mutation)]) -> Result<Vec<Change>, Error> {
        if changes.is_empty() {
            return Ok(Vec::new());
        }
        let mut seen = BTreeSet::new();
        for (scope, input) in changes {
            if !seen.insert((scope.as_str(), input.id.as_str())) {
                return Err(Error::Invalid("a list of changes names each row once", crate::cause!()));
            }
            if input.deleted && !input.value.is_null() {
                return Err(Error::Invalid("a delete must not include a new value", crate::cause!()));
            }
        }
        let mut link = self.link()?;
        link.begin()?;
        match self.mutate_many_in(&mut link, changes) {
            Ok(done) => {
                link.commit()?;
                drop(link);
                self.signal.beat();
                Ok(done)
            }
            Err(error) => {
                link.rollback();
                Err(error)
            }
        }
    }

    fn mutate_many_in(&self, link: &mut super::link::Link, changes: &[(String, Mutation)]) -> Result<Vec<Change>, Error> {
        let lock = self.dialect.lock_read();
        // Read every row and every tombstone the list names, grouped by the table each scope is kept in, all in one round trip.
        let mut groups: BTreeMap<String, (Option<&'static super::DeclaredTable>, Vec<(&str, &str)>)> = BTreeMap::new();
        for (scope, input) in changes {
            let table = Self::table_of(scope);
            let name = table.map_or_else(|| declared().generic.clone(), |table| table.table.clone());
            groups.entry(name).or_insert_with(|| (table, Vec::new())).1.push((scope.as_str(), input.id.as_str()));
        }
        let mut statements: Vec<(String, Vec<Cell>, Option<Option<&'static super::DeclaredTable>>)> = Vec::new();
        for (name, (table, pairs)) in &groups {
            let columns = match table {
                Some(table) => format!("scope, {}", table.selected()),
                None => "scope, id, version, request_key, request_identity, value, changed".to_owned(),
            };
            for batch in pairs.chunks(PAIRS_AT_ONCE) {
                // (scope, id) IN (VALUES ...) is answered from the (scope, id) key, as `get_scoped` reads.
                let marks = vec!["(?, ?)"; batch.len()].join(", ");
                let params: Vec<Cell> = batch.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect();
                statements.push((format!("SELECT {columns} FROM {name} WHERE (scope, id) IN (VALUES {marks}){lock}"), params, Some(*table)));
            }
        }
        let all: Vec<(&str, &str)> = changes.iter().map(|(scope, input)| (scope.as_str(), input.id.as_str())).collect();
        for batch in all.chunks(PAIRS_AT_ONCE) {
            let marks = vec!["(?, ?)"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect();
            statements.push((format!("SELECT scope, id, version, changed FROM ns_gone WHERE (scope, id) IN (VALUES {marks}){lock}"), params, None));
        }
        let asked: Vec<(&str, &[Cell])> = statements.iter().map(|(sql, params, _)| (sql.as_str(), &params[..])).collect();
        let answers = link.query_together(&asked)?;
        let mut held: BTreeMap<(String, String), super::Record> = BTreeMap::new();
        let mut gone: BTreeMap<(String, String), i64> = BTreeMap::new();
        for ((_, _, kind), rows) in statements.iter().zip(answers) {
            for cells in rows {
                let scope = cells[0].as_text().ok_or(crate::cause!(Error::Unavailable))?;
                match kind {
                    Some(Some(table)) => {
                        let (record, _, _) = Self::record(table, &cells[1..])?;
                        held.insert((scope, record.id.clone()), record);
                    }
                    Some(None) => {
                        let (record, _, _) = Self::generic_record(&cells[1..])?;
                        held.insert((scope, record.id.clone()), record);
                    }
                    None => {
                        let id = cells[1].as_text().ok_or(crate::cause!(Error::Unavailable))?;
                        gone.insert((scope, id), cells[2].as_int().unwrap_or(0));
                    }
                }
            }
        }
        // Judge every change before any is written, as `change` judges one.
        struct Planned<'a> {
            scope: &'a str,
            input: &'a Mutation,
            value: Value,
            current: Option<super::Record>,
            version: i64,
            writes: bool,
        }
        let mut planned = Vec::with_capacity(changes.len());
        for (scope, input) in changes {
            let key = (scope.clone(), input.id.clone());
            let current = held.get(&key).cloned();
            let held_version = current.as_ref().map(|record| record.version).or(gone.get(&key).copied()).unwrap_or(0);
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
            planned.push(Planned { scope, input, value, current, version: held_version + 1, writes });
        }
        // The change orders, taken together: the order row is held from here to the commit.
        let count = planned.iter().filter(|plan| plan.writes).count() as i64;
        let mut order = if count > 0 {
            let last = link
                .query(
                    "INSERT INTO ns_order (one, last) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET last = ns_order.last + ? RETURNING last",
                    &[Cell::int(count), Cell::int(count)],
                )?
                .first()
                .and_then(|cells| cells[0].as_int())
                .ok_or(crate::cause!(Error::Unavailable))?;
            last - count
        } else {
            0
        };
        // The writes, gathered by kind and sent as a few statements of many rows each: a direct connection waits for every
        // statement's answer, so one statement a row would cost one round trip a row.
        let mut done = Vec::with_capacity(planned.len());
        let mut scopes = BTreeSet::new();
        let mut cleared: Vec<(String, String)> = Vec::new(); // every written row: its tombstone goes
        let mut removed: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new(); // table -> rows taken out (deleted or rewritten)
        let mut tombstones: Vec<Vec<Cell>> = Vec::new();
        let mut inserted: BTreeMap<String, (Option<&'static super::DeclaredTable>, Vec<Vec<Cell>>)> = BTreeMap::new();
        for plan in planned {
            if !plan.writes {
                done.push(Change { sequence: 0, changed: plan.current.as_ref().map_or(0, |record| record.changed), id: plan.input.id.clone(), version: plan.version - 1, deleted: false, value: Some(plan.value) });
                continue;
            }
            order += 1;
            let Planned { scope, input, mut value, current, version, .. } = plan;
            let table = Self::table_of(scope);
            let minted = table.and_then(|table| table.minted.as_deref());
            if let (Some(field), Some(fields)) = (minted, value.as_object_mut()) {
                if !input.deleted && fields.get(field).is_none_or(Value::is_null) {
                    fields.insert(field.to_owned(), Value::from(order));
                }
            }
            let identity = Self::identity_of(input);
            let name = table.map_or_else(|| declared().generic.clone(), |table| table.table.clone());
            cleared.push((scope.to_owned(), input.id.clone()));
            if input.deleted || current.is_some() {
                removed.entry(name.clone()).or_default().push((scope.to_owned(), input.id.clone()));
            }
            if input.deleted {
                let kept = minted.and_then(|field| current.as_ref().and_then(|record| record.value.get(field)).and_then(Value::as_i64));
                tombstones.push(vec![Cell::text(scope), Cell::text(&input.id), Cell::int(version), Cell::text(&input.request_key), Cell::text(&identity), Cell::Int(kept), Cell::int(order)]);
            } else {
                let mut cells = vec![Cell::text(scope), Cell::text(&input.id), Cell::int(version), Cell::text(&input.request_key), Cell::text(&identity)];
                match table {
                    Some(table) => cells.extend(Self::cells_of(table, &value)?),
                    None => cells.push(Cell::text(&serde_json::to_string(&value).map_err(unavailable)?)),
                }
                cells.push(Cell::int(order));
                inserted.entry(name).or_insert_with(|| (table, Vec::new())).1.push(cells);
            }
            scopes.insert(scope.to_owned());
            done.push(Change { sequence: 0, changed: order, id: input.id.clone(), version, deleted: input.deleted, value: (!input.deleted).then_some(value) });
        }
        let keyed = |rows: &[(String, String)]| -> (String, Vec<Cell>) {
            (vec!["(?, ?)"; rows.len()].join(", "), rows.iter().flat_map(|(scope, id)| [Cell::text(scope), Cell::text(id)]).collect())
        };
        for batch in cleared.chunks(PAIRS_AT_ONCE) {
            let (marks, params) = keyed(batch);
            link.execute(&format!("DELETE FROM ns_gone WHERE (scope, id) IN (VALUES {marks})"), &params)?;
        }
        for (name, rows) in &removed {
            for batch in rows.chunks(PAIRS_AT_ONCE) {
                let (marks, params) = keyed(batch);
                link.execute(&format!("DELETE FROM {name} WHERE (scope, id) IN (VALUES {marks})"), &params)?;
            }
        }
        for batch in tombstones.chunks(PAIRS_AT_ONCE) {
            let marks = vec!["(?, ?, ?, ?, ?, ?, ?)"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().flatten().cloned().collect();
            link.execute(&format!("INSERT INTO ns_gone (scope, id, version, request_key, request_identity, minted, changed) VALUES {marks}"), &params)?;
        }
        for (name, (table, rows)) in &inserted {
            let columns = match table {
                Some(table) => format!("{}, extra", table.column_list()),
                None => "value".to_owned(),
            };
            for batch in rows.chunks(PAIRS_AT_ONCE) {
                let width = batch[0].len();
                let marks = vec![format!("({})", vec!["?"; width].join(", ")); batch.len()].join(", ");
                let params: Vec<Cell> = batch.iter().flatten().cloned().collect();
                link.execute(&format!("INSERT INTO {name} (scope, id, version, request_key, request_identity, {columns}, changed) VALUES {marks}"), &params)?;
            }
        }
        // Every changed scope's stamp moves once, and other processes hear one change.
        let scopes: Vec<String> = scopes.into_iter().collect();
        for batch in scopes.chunks(PAIRS_AT_ONCE) {
            let tuples = vec!["(?, 1)"; batch.len()].join(", ");
            let params: Vec<Cell> = batch.iter().map(|scope| Cell::text(scope)).collect();
            link.execute(&format!("INSERT INTO ns_stamp (scope, stamp) VALUES {tuples} ON CONFLICT (scope) DO UPDATE SET stamp = ns_stamp.stamp + 1"), &params)?;
        }
        if self.dialect == Dialect::Postgres {
            link.defer_plain(&format!("NOTIFY {}", super::CHANNEL))?;
        }
        Ok(done)
    }
}

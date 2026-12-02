//! Rename many names at once: what `move_names` does for one name (src/account_files/names.rs `carry_name`), for a list of
//! (from, to) names, written as one list of changes through the store's `mutate_many` (src/store/many.rs), so a list of
//! hundreds of renames costs a few round trips instead of a dozen each.
//!
//! For each rename, as `carry_name` does in the live tree: the name's record is written at `to` (kind `namespace-name`, its
//! `name` and `named_at` new, its stable `item` carried, so a rename is never a delete plus a create); the folders `to` sits in
//! are made when they are not there; the file lists the new name in its `names` and no longer the old one; and the old name
//! leaves a tombstone. Bytes never move. A `to` that already names the same file only drops `from`; a `to` that names another
//! file refuses that rename (`destination_names_another_file`); a `from` that is not there refuses it (`not_found`). Refused
//! renames are answered and left out; the others are written together. If the store refuses the list (a writer changed one of
//! its rows between the read and the write), nothing was written and the caller may ask again.

use super::{parent, FILES, FOLDER_KIND, LIVE, NAME_KIND};
use crate::store::{Error, Mutation, Rows, SqlStore};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// What happened to one rename of the list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Moved {
    Moved,
    AlreadyThere,
    Refused(&'static str),
}

/// The folders a name sits in, from its own folder up to (not including) the root.
fn folders_of(name: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut folder = parent(name).to_owned();
    while folder != "/" && !folder.is_empty() {
        found.push(folder.clone());
        folder = parent(&folder).to_owned();
    }
    found
}

/// The (scope, id) pairs of a list, borrowed.
fn pairs(list: &[(String, String)]) -> Vec<(&str, &str)> {
    list.iter().map(|(scope, id)| (scope.as_str(), id.as_str())).collect()
}

/// Rename each (from, to) of `moves`; `now` is the ISO time each new name is named at, `request` the request key prefix.
pub fn move_many(store: &SqlStore, moves: &[(String, String)], now: &str, request: &str) -> Result<Vec<Moved>, Error> {
    let sources: Vec<(String, String)> = moves.iter().map(|(from, _)| (LIVE.names(parent(from)), from.clone())).collect();
    let targets: Vec<(String, String)> = moves.iter().map(|(_, to)| (LIVE.names(parent(to)), to.clone())).collect();
    let mut folders: Vec<(String, String)> = moves.iter().flat_map(|(_, to)| folders_of(to)).map(|folder| (LIVE.folders(parent(&folder)), folder)).collect();
    folders.sort();
    folders.dedup();
    let from_rows = store.get_scoped(&pairs(&sources))?;
    let to_rows = store.get_scoped(&pairs(&targets))?;
    let folder_rows = store.get_scoped(&pairs(&folders))?;

    let mut outcome = vec![Moved::Moved; moves.len()];
    let mut taken: BTreeMap<String, usize> = BTreeMap::new();
    for (at, (from, to)) in moves.iter().enumerate() {
        let Some(source) = &from_rows[at] else {
            outcome[at] = Moved::Refused("not_found");
            continue;
        };
        let file = source.value.get("file").and_then(Value::as_str);
        match &to_rows[at] {
            Some(held) if file.is_some() && held.value.get("file").and_then(Value::as_str) == file => outcome[at] = Moved::AlreadyThere,
            Some(_) => outcome[at] = Moved::Refused("destination_names_another_file"),
            None if from == to => outcome[at] = Moved::Refused("same_name"),
            None => {
                if let Some(first) = taken.insert(to.clone(), at) {
                    // Two names of this list land on one new name: the first keeps it.
                    taken.insert(to.clone(), first);
                    outcome[at] = Moved::Refused("destination_taken_in_this_list");
                }
            }
        }
    }

    // The files whose names change, read together, then each changed once with every name of the list it gains and loses.
    let mut file_ids: Vec<String> = moves
        .iter()
        .enumerate()
        .filter(|(at, _)| matches!(outcome[*at], Moved::Moved | Moved::AlreadyThere))
        .filter_map(|(at, _)| from_rows[at].as_ref().and_then(|row| row.value.get("file")).and_then(Value::as_str).map(str::to_owned))
        .collect();
    file_ids.sort();
    file_ids.dedup();
    let id_refs: Vec<&str> = file_ids.iter().map(String::as_str).collect();
    let file_rows = store.get_many(FILES, &id_refs)?;
    let mut files: BTreeMap<String, (i64, Value)> = BTreeMap::new();
    for (id, row) in file_ids.iter().zip(file_rows) {
        if let Some(row) = row.filter(|row| row.value.is_object()) {
            files.insert(id.clone(), (row.version, row.value));
        }
    }

    let mut changes: Vec<(String, Mutation)> = Vec::new();
    let mut changed_files: BTreeMap<String, bool> = BTreeMap::new();
    for (at, (from, to)) in moves.iter().enumerate() {
        if !matches!(outcome[at], Moved::Moved | Moved::AlreadyThere) {
            continue;
        }
        let Some(source) = &from_rows[at] else { continue };
        if outcome[at] == Moved::Moved {
            let mut value = source.value.clone();
            value["kind"] = json!(NAME_KIND);
            value["name"] = json!(to);
            value["named_at"] = json!(now);
            changes.push((targets[at].0.clone(), Mutation { id: to.clone(), expected_version: -1, request_key: format!("{request}:{at}:placed"), deleted: false, value }));
        }
        if let Some(file) = source.value.get("file").and_then(Value::as_str) {
            if let Some((_, value)) = files.get_mut(file) {
                if !value.get(LIVE.listed_in).is_some_and(Value::is_array) {
                    value[LIVE.listed_in] = json!([]);
                }
                if let Some(names) = value.get_mut(LIVE.listed_in).and_then(Value::as_array_mut) {
                    names.retain(|name| name.as_str() != Some(from.as_str()));
                    if !names.iter().any(|name| name.as_str() == Some(to.as_str())) {
                        names.push(json!(to));
                    }
                }
                changed_files.insert(file.to_owned(), true);
            }
        }
        changes.push((sources[at].0.clone(), Mutation { id: from.clone(), expected_version: source.version, request_key: format!("{request}:{at}:left"), deleted: true, value: Value::Null }));
    }
    for ((scope, folder), row) in folders.iter().zip(folder_rows) {
        if row.is_none() {
            changes.push((scope.clone(), Mutation { id: folder.clone(), expected_version: -1, request_key: format!("{request}:folder:{folder}"), deleted: false, value: json!({ "kind": FOLDER_KIND, "folder": folder }) }));
        }
    }
    for file in changed_files.keys() {
        let (version, value) = &files[file];
        changes.push((FILES.to_owned(), Mutation { id: file.clone(), expected_version: *version, request_key: format!("{request}:file:{file}"), deleted: false, value: value.clone() }));
    }
    store.mutate_many(&changes)?;
    Ok(outcome)
}

/// Take away the folders of `folders` (full folder names) that hold no name and no folder now, as one list of changes (each
/// leaves a tombstone, as a carry's emptied source folder would). A folder that holds anything is left and counted. Give the
/// deepest folders first, in lists of one depth: a folder whose child folders were taken away in an earlier list is empty.
/// Answers (taken away, left).
pub fn remove_empty_folders(store: &SqlStore, folders: &[String], request: &str) -> Result<(u64, u64), Error> {
    let rows: Vec<(String, String)> = folders.iter().filter(|folder| folder.as_str() != "/").map(|folder| (LIVE.folders(parent(folder)), folder.clone())).collect();
    let held = store.get_scoped(&pairs(&rows))?;
    let mut changes = Vec::new();
    let mut left = 0;
    for ((scope, folder), row) in rows.iter().zip(held) {
        let Some(row) = row else { continue };
        let names = store.list_page(&LIVE.names(folder), "", 1)?.items;
        let children = store.list_page(&LIVE.folders(folder), "", 1)?.items;
        if !names.is_empty() || !children.is_empty() {
            left += 1;
            continue;
        }
        changes.push((scope.clone(), Mutation { id: folder.clone(), expected_version: row.version, request_key: format!("{request}:empty:{folder}"), deleted: true, value: Value::Null }));
    }
    store.mutate_many(&changes)?;
    Ok((changes.len() as u64, left))
}

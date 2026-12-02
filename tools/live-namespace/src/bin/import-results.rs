// Keep many results about files at once, straight into the person's rows (src/account_files/import_results.rs).
//
//   import-results --from FILE --login-fd N [--batch N] [--checkpoint FILE]
//
// FILE holds one result a line, `{identity, kind, value, produced_by?}` (the items `record_file_results` takes). The database
// login is the attached field `own-rows-postgres-connection` on descriptor N, read once and never printed (as `live-namespace
// rows --login-fd` reads it). Results go in `--batch` at a time (default 1000, at most 20,000), each batch one transaction of
// the store's own `add_new`, then each kind's count moves by what the batch added. `--checkpoint FILE` keeps the next line
// to do after every batch, so a run that stops starts again there; running the same lines again adds nothing (add_new keeps
// only rows the store does not hold). Prints one JSON line a batch and one at the end; a refused line is printed with its
// number and why, and the others are kept.

use live_namespace::{
    account_files::import_results::{count_value, rows_of_result},
    secrets::{held_name, Held},
    store::{link::Link, postgres_connections, Mutation, Rows, SqlStore},
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, io::BufRead, process::ExitCode};

const USAGE: &str = "usage: import-results --from FILE --login-fd N [--batch N] [--checkpoint FILE]";
const COUNTS: &str = "@account-files/result-counts";

fn run(args: &[String]) -> Result<(), String> {
    let (mut from, mut fd, mut batch, mut checkpoint) = (None, None, 1000usize, None);
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        match (flag.as_str(), rest.next()) {
            ("--from", Some(file)) => from = Some(file.clone()),
            ("--login-fd", Some(n)) => fd = Some(n.parse::<i32>().ok().filter(|n| *n >= 3).ok_or(USAGE)?),
            ("--batch", Some(n)) => batch = n.parse().ok().filter(|n| (1..=20_000).contains(n)).ok_or(USAGE)?,
            ("--checkpoint", Some(file)) => checkpoint = Some(file.clone()),
            _ => return Err(USAGE.into()),
        }
    }
    let (from, fd) = (from.ok_or(USAGE)?, fd.ok_or(USAGE)?);
    let start: usize = match &checkpoint {
        Some(file) => std::fs::read_to_string(file).ok().and_then(|text| text.trim().parse().ok()).unwrap_or(0),
        None => 0,
    };
    let held = Held::from_descriptors(&[("own-rows-postgres", "connection", fd)]).map_err(|error| format!("{error:?}"))?;
    let name = held_name("own-rows-postgres", "connection").map_err(|error| format!("{error:?}"))?;
    let login = held.plain(&name).map_err(|_| "the database login is not attached on the descriptor".to_owned())?;
    let links = (0..postgres_connections().max(1)).map(|_| Link::postgres(login.as_str())).collect::<Result<Vec<_>, _>>().map_err(|error| format!("{error:?}"))?;
    drop(login);
    let store = SqlStore::open_many(links).map_err(|error| format!("{error:?}"))?;

    let file = std::fs::File::open(&from).map_err(|error| format!("{from}: {error}"))?;
    let mut lines = std::io::BufReader::new(file).lines().enumerate().skip(start).peekable();
    let (mut added, mut skipped, mut refused, mut at) = (0u64, 0u64, 0u64, start);
    while lines.peek().is_some() {
        let mut records = Vec::with_capacity(batch);
        let mut indexes = Vec::with_capacity(batch);
        let mut kinds: BTreeMap<String, ()> = BTreeMap::new();
        for (number, line) in lines.by_ref().take(batch) {
            at = number + 1;
            let line = line.map_err(|error| error.to_string())?;
            if line.trim().is_empty() {
                continue;
            }
            let item: Value = match serde_json::from_str(&line) {
                Ok(item) => item,
                Err(_) => {
                    refused += 1;
                    println!("{}", json!({"line": number, "refused": "not_json"}));
                    continue;
                }
            };
            match rows_of_result(&item) {
                Ok([record, index]) => {
                    kinds.insert(record.1.clone(), ());
                    records.push(record);
                    indexes.push(index);
                }
                Err(why) => {
                    refused += 1;
                    println!("{}", json!({"line": number, "refused": why}));
                }
            }
        }
        let kind = kinds.keys().next().cloned();
        if kinds.len() > 1 {
            return Err("one batch holds results of one kind, so its count moves once: split the file by kind".into());
        }
        let kept = store.add_new(&records, &format!("import-results:{at}:")).map_err(|error| format!("results before line {at} were not added: {error:?}"))?;
        store.add_new(&indexes, &format!("import-results-index:{at}:")).map_err(|error| format!("index before line {at} was not added: {error:?}"))?;
        if let (Some(kind), true) = (kind, kept.added > 0) {
            // The count moves against the version read, as `count_result` moves it; a write between is tried again.
            let mut tries = 0;
            loop {
                let (version, held) = store.held_record_with_version(COUNTS, &kind).map_err(|error| format!("{error:?}"))?;
                let value = count_value(&kind, held.as_ref().map(|record| &record.value), kept.added);
                let change = Mutation { id: kind.clone(), expected_version: version, request_key: format!("import-results:count:{kind}:{at}"), deleted: false, value };
                match store.mutate(COUNTS, change) {
                    Ok(_) => break,
                    Err(error) if tries < 5 => {
                        tries += 1;
                        eprintln!("count of {kind} tried again after {error:?}");
                    }
                    Err(error) => return Err(format!("count of {kind} did not move: {error:?}")),
                }
            }
        }
        added += kept.added;
        skipped += kept.skipped;
        if let Some(file) = &checkpoint {
            std::fs::write(file, at.to_string()).map_err(|error| error.to_string())?;
        }
        println!("{}", json!({"through_line": at, "added": kept.added, "skipped": kept.skipped}));
    }
    println!("{}", json!({"done": true, "added": added, "skipped": skipped, "refused": refused, "next_line": at}));
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(refusal) => {
            eprintln!("import-results: {refusal}");
            ExitCode::FAILURE
        }
    }
}

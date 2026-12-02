// Rename many names at once, straight in the person's rows (src/account_files/move_many.rs).
//
//   move-many --from FILE --login-fd N [--batch N] [--checkpoint FILE]
//   move-many --empty-folders FILE --login-fd N        (one folder name a line: those that hold nothing are taken away, deepest first)
//
// FILE holds one rename a line, `{"from": "/old/name", "to": "/new/name"}`. The database login is the attached field
// `own-rows-postgres-connection` on descriptor N, read once and never printed. Renames go `--batch` at a time (default 500, at
// most 5,000), each batch one transaction; a batch the store refuses because a writer changed one of its rows is read and asked
// again (up to 5 times). `--checkpoint FILE` keeps the next line after every batch. Prints one JSON line a batch with what
// happened to its renames, one line for each refused rename, and one line at the end.

use live_namespace::{
    account_files::move_many::{move_many, remove_empty_folders, Moved},
    secrets::{held_name, Held},
    store::{Error, SqlStore},
};
use serde_json::{json, Value};
use std::{io::BufRead, process::ExitCode};

const USAGE: &str = "usage: move-many (--from FILE | --empty-folders FILE) --login-fd N [--batch N] [--checkpoint FILE]";

fn run(args: &[String]) -> Result<(), String> {
    let (mut from, mut fd, mut batch, mut checkpoint, mut empty) = (None, None, 500usize, None, None);
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        match (flag.as_str(), rest.next()) {
            ("--from", Some(file)) => from = Some(file.clone()),
            ("--login-fd", Some(n)) => fd = Some(n.parse::<i32>().ok().filter(|n| *n >= 3).ok_or(USAGE)?),
            ("--batch", Some(n)) => batch = n.parse().ok().filter(|n| (1..=5_000).contains(n)).ok_or(USAGE)?,
            ("--checkpoint", Some(file)) => checkpoint = Some(file.clone()),
            ("--empty-folders", Some(file)) => empty = Some(file.clone()),
            _ => return Err(USAGE.into()),
        }
    }
    let fd = fd.ok_or(USAGE)?;
    if empty.is_none() && from.is_none() {
        return Err(USAGE.into());
    }
    let start: usize = checkpoint.as_ref().and_then(|file| std::fs::read_to_string(file).ok()).and_then(|text| text.trim().parse().ok()).unwrap_or(0);
    let held = Held::from_descriptors(&[("own-rows-postgres", "connection", fd)]).map_err(|error| format!("{error:?}"))?;
    let name = held_name("own-rows-postgres", "connection").map_err(|error| format!("{error:?}"))?;
    let login = held.plain(&name).map_err(|_| "the database login is not attached on the descriptor".to_owned())?;
    let store = SqlStore::postgres(login.as_str()).map_err(|error| format!("{error:?}"))?;
    drop(login);
    if let Some(file) = empty {
        // Deepest first, one depth a list, so a parent is judged after its children were taken away.
        let mut folders: Vec<String> = std::fs::read_to_string(&file).map_err(|error| format!("{file}: {error}"))?.lines().map(|line| line.trim_end_matches('\r')).filter(|line| line.starts_with('/')).map(str::to_owned).collect();
        folders.sort_by_key(|folder| std::cmp::Reverse(folder.matches('/').count()));
        let (mut removed, mut left) = (0, 0);
        let mut at = 0;
        while at < folders.len() {
            let depth = folders[at].matches('/').count();
            let end = folders[at..].iter().position(|folder| folder.matches('/').count() != depth).map_or(folders.len(), |n| at + n);
            for group in folders[at..end].chunks(batch) {
                let (r, l) = remove_empty_folders(&store, group, &format!("move-many-empty:{depth}:{at}")).map_err(|error| format!("{error:?}"))?;
                removed += r;
                left += l;
                println!("{}", json!({"depth": depth, "removed": r, "left": l}));
            }
            at = end;
        }
        println!("{}", json!({"done": true, "removed": removed, "left": left}));
        return Ok(());
    }
    let from = from.ok_or(USAGE)?;

    let lines: Vec<(usize, (String, String))> = std::io::BufReader::new(std::fs::File::open(&from).map_err(|error| format!("{from}: {error}"))?)
        .lines()
        .enumerate()
        .skip(start)
        .filter_map(|(number, line)| {
            let item: Value = serde_json::from_str(&line.ok()?).ok()?;
            Some((number, (item.get("from")?.as_str()?.to_owned(), item.get("to")?.as_str()?.to_owned())))
        })
        .collect();
    let (mut moved, mut there, mut refused) = (0u64, 0u64, 0u64);
    let mut next = start;
    for group in lines.chunks(batch) {
        let moves: Vec<(String, String)> = group.iter().map(|(_, pair)| pair.clone()).collect();
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let request = format!("move-many:{}", group[0].0);
        let mut tries = 0;
        let began = std::time::Instant::now();
        let outcome = loop {
            match move_many(&store, &moves, &now, &request) {
                Ok(outcome) => break outcome,
                Err(Error::Conflict(..)) if tries < 5 => tries += 1,
                // A link the database dropped is opened again by the next statement; the batch wrote nothing, so it is asked again.
                Err(Error::Unavailable(..)) if tries < 5 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_secs(5 * tries as u64));
                }
                Err(error) => return Err(format!("the batch from line {} was not written: {error:?}", group[0].0)),
            }
        };
        let (mut m, mut t, mut r) = (0, 0, 0);
        for ((number, (from, to)), what) in group.iter().zip(&outcome) {
            match what {
                Moved::Moved => m += 1,
                Moved::AlreadyThere => t += 1,
                Moved::Refused(why) => {
                    r += 1;
                    println!("{}", json!({"line": number, "from": from, "to": to, "refused": why}));
                }
            }
        }
        moved += m;
        there += t;
        refused += r;
        next = group.last().map_or(next, |(number, _)| number + 1);
        if let Some(file) = &checkpoint {
            std::fs::write(file, next.to_string()).map_err(|error| error.to_string())?;
        }
        println!("{}", json!({"through_line": next, "moved": m, "already_there": t, "refused": r, "tries": tries + 1, "seconds": began.elapsed().as_secs_f32()}));
    }
    println!("{}", json!({"done": true, "moved": moved, "already_there": there, "refused": refused, "next_line": next}));
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(refusal) => {
            eprintln!("move-many: {refusal}");
            ExitCode::FAILURE
        }
    }
}

// src/main.rs
//
// Purpose: The Namespace tool program: the person's files, served from one state folder.
//
//   live-namespace mcp   --state FOLDER [--settings FILE] [--computer JSON]   MCP over stdio: each operation of the account files is a
//                        tool, and `this_computer` answers the computer the run is on ({id, label}, as the engine fills it)
//   live-namespace serve-shares --state FOLDER [--settings FILE]   the public byte route of a share (src/share_bytes), on the loopback
//                        address settings.json `share_bytes` names
//   live-namespace account-files-bind [show] --state FOLDER [--settings FILE]   bind the origins of the person's files to them
//   live-namespace rows --state FOLDER (--login-fd N | --sqlite FILE)   MCP over stdio: the person's names rows answered to the files
//                        run (src/serve/rows.rs), the one run that holds the database login
//   live-namespace prepare-totals --state FOLDER (--login-fd N | --sqlite FILE)   the one-time install of the database's kept totals
//                        (src/store/mod.rs `prepare_totals`): one transaction that waits at most 3 s for the counted tables and gives up
//                        with a named reason, changing nothing. No other command takes a table lock; until this has run, only the
//                        totals call answers "totals not prepared" and every other call is served. Prints {installed, seconds}
//   live-namespace send-files --state FOLDER [--settings FILE] --list FILE|- [--in-flight N] [--batch N] [--priority interactive|bulk]   put many files of this
//                        computer into the person's Files: bytes several at once, rows a batch at once, each identity once
//                        (src/serve/send_files.rs)
//   live-namespace send-files --state FOLDER [--settings FILE] --one [--root FOLDER]   keep one file of this computer (tool:send-a-local-file-to-files):
//                        stdin is {path, owner?}, stdout one answer {identity, bytes, name, held, sent_bytes, pieces, queued_seconds},
//                        or {refused, code}; one such send at a time on this computer (src/serve/send_files.rs `one`); with --root (the
//                        folder the engine granted the run, read-a-folder) the file must lie in it too
//   live-namespace serve-reads --state FOLDER [--settings FILE] --stream-version N [--idle-seconds N]   read the person's Files on this
//                        computer with no engine between: span bytes raw and any account files call, on one loopback port under a
//                        random path (src/serve/reads.rs), until stdin ends or, with --idle-seconds, until idle that long (a run
//                        every stream shares);
//
// A credential is never an argument: the engine attaches the person's `files-store` connection (and the database's own) to the run on
// the file descriptors `settings.json` `attached` names (src/serve/mod.rs). The program opens no port: the engine runs `mcp` as a
// session that takes calls (its tool row), and every caller reaches the person's files through the engine's one door.
//
// Non-Negotiable Invariants:
// - A refusal names what was wrong with the run, never a value of the connection.
// - `mcp` ends when its input ends and every call has answered.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

mod serve;

use serde_json::Value;
use serve::{settings::Settings, Namespace};
use std::{
    io::{self, BufReader},
    path::PathBuf,
    process::ExitCode,
    sync::Arc,
};

const USAGE: &str = "usage: live-namespace prepare-totals --state FOLDER (--login-fd N | --sqlite FILE) | mcp --state FOLDER [--settings FILE] [--computer JSON] | serve-shares --state FOLDER [--settings FILE] | account-files-bind [show] --state FOLDER [--settings FILE] | rows --state FOLDER (--login-fd N | --sqlite FILE) | import-index --from FOLDER --origin ID --state FOLDER (--login-fd N | --sqlite FILE) [--under FOLDER] [--batch N] [--look] | send-files --state FOLDER [--settings FILE] (--list FILE|- [--in-flight N] [--batch N] [--priority interactive|bulk] | --one [--root FOLDER]) | serve-reads --state FOLDER [--settings FILE] --stream-version N [--idle-seconds N]";

enum Command {
    Serve { state: PathBuf, settings: Option<PathBuf>, computer: Value },
    Shares { state: PathBuf, settings: Option<PathBuf> },
    Bind { show: bool, state: PathBuf, settings: Option<PathBuf> },
    Rows { state: PathBuf, kept: serve::rows::Kept },
    PrepareTotals { state: PathBuf, kept: serve::rows::Kept },
    Import { from: PathBuf, origin: String, state: PathBuf, kept: serve::rows::Kept, under: Option<String>, batch: usize, look: bool },
    /// `list` none: `--one`, one file named on stdin.
    Send { state: PathBuf, settings: Option<PathBuf>, list: Option<PathBuf>, in_flight: usize, batch: usize, bulk: bool, root: Option<PathBuf> },
    Reads { state: PathBuf, settings: Option<PathBuf>, idle: Option<std::time::Duration> },
}

/// The `--state` and `--settings` flags of a command; with no `--settings`, the settings the program was built with.
fn flags(args: &[String]) -> Result<(PathBuf, Option<PathBuf>), String> {
    let (mut state, mut settings) = (None, None);
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        match (flag.as_str(), rest.next()) {
            ("--state", Some(folder)) => state = Some(PathBuf::from(folder)),
            ("--settings", Some(file)) => settings = Some(PathBuf::from(file)),
            _ => return Err(USAGE.into()),
        }
    }
    Ok((state.ok_or(USAGE)?, settings))
}

fn parse(args: &[String]) -> Result<Command, String> {
    let command = args.first().map(String::as_str).ok_or(USAGE)?;
    match command {
        "mcp" => {
            // `--computer` comes last when it is given: the engine fills it from the computer the run is on.
            let (rest, computer) = match args.len().checked_sub(2).map(|at| (&args[at], &args[at + 1])) {
                Some((flag, text)) if flag == "--computer" => {
                    let computer: Value = serde_json::from_str(text).map_err(|_| USAGE.to_owned())?;
                    if !computer["id"].is_string() {
                        return Err(USAGE.into());
                    }
                    (&args[1..args.len() - 2], computer)
                }
                _ => (&args[1..], Value::Null),
            };
            let (state, settings) = flags(rest)?;
            Ok(Command::Serve { state, settings, computer })
        }
        "serve-shares" => {
            let (state, settings) = flags(&args[1..])?;
            Ok(Command::Shares { state, settings })
        }
        "account-files-bind" => {
            let show = args.get(1).is_some_and(|word| word == "show");
            let (state, settings) = flags(&args[1 + usize::from(show)..])?;
            Ok(Command::Bind { show, state, settings })
        }
        "rows" => {
            let (mut state, mut kept) = (None, None);
            let mut rest = args[1..].iter();
            while let Some(flag) = rest.next() {
                match (flag.as_str(), rest.next()) {
                    ("--state", Some(folder)) => state = Some(PathBuf::from(folder)),
                    ("--login-fd", Some(fd)) => kept = Some(serve::rows::Kept::Postgres { fd: fd.parse().ok().filter(|fd| *fd >= 3).ok_or(USAGE)? }),
                    ("--sqlite", Some(file)) => kept = Some(serve::rows::Kept::Sqlite { file: file.clone() }),
                    _ => return Err(USAGE.into()),
                }
            }
            Ok(Command::Rows { state: state.ok_or(USAGE)?, kept: kept.ok_or(USAGE)? })
        }
        "prepare-totals" => {
            let (mut state, mut kept) = (None, None);
            let mut rest = args[1..].iter();
            while let Some(flag) = rest.next() {
                match (flag.as_str(), rest.next()) {
                    ("--state", Some(folder)) => state = Some(PathBuf::from(folder)),
                    ("--login-fd", Some(fd)) => kept = Some(serve::rows::Kept::Postgres { fd: fd.parse().ok().filter(|fd| *fd >= 3).ok_or(USAGE)? }),
                    ("--sqlite", Some(file)) => kept = Some(serve::rows::Kept::Sqlite { file: file.clone() }),
                    _ => return Err(USAGE.into()),
                }
            }
            Ok(Command::PrepareTotals { state: state.ok_or(USAGE)?, kept: kept.ok_or(USAGE)? })
        }
        "import-index" => {
            let (mut from, mut origin, mut state, mut kept, mut under, mut batch, mut look) = (None, None, None, None, None, 2000, false);
            let mut rest = args[1..].iter();
            while let Some(flag) = rest.next() {
                if flag == "--look" {
                    look = true;
                    continue;
                }
                match (flag.as_str(), rest.next()) {
                    ("--from", Some(folder)) => from = Some(PathBuf::from(folder)),
                    ("--origin", Some(id)) => origin = Some(id.clone()),
                    ("--state", Some(folder)) => state = Some(PathBuf::from(folder)),
                    ("--login-fd", Some(fd)) => kept = Some(serve::rows::Kept::Postgres { fd: fd.parse().ok().filter(|fd| *fd >= 3).ok_or(USAGE)? }),
                    ("--sqlite", Some(file)) => kept = Some(serve::rows::Kept::Sqlite { file: file.clone() }),
                    ("--under", Some(folder)) => under = Some(folder.clone()),
                    ("--batch", Some(count)) => batch = count.parse().ok().filter(|count| (1..=20_000).contains(count)).ok_or(USAGE)?,
                    _ => return Err(USAGE.into()),
                }
            }
            Ok(Command::Import { from: from.ok_or(USAGE)?, origin: origin.ok_or(USAGE)?, state: state.ok_or(USAGE)?, kept: kept.ok_or(USAGE)?, under, batch, look })
        }
        "serve-reads" => {
            let (mut state, mut settings, mut stream, mut idle) = (None, None, None, None);
            let mut rest = args[1..].iter();
            while let Some(flag) = rest.next() {
                match (flag.as_str(), rest.next()) {
                    ("--state", Some(folder)) => state = Some(PathBuf::from(folder)),
                    ("--settings", Some(file)) => settings = Some(PathBuf::from(file)),
                    ("--stream-version", Some(version)) => stream = Some(version.parse::<u64>().map_err(|_| USAGE)?),
                    ("--idle-seconds", Some(seconds)) => {
                        let seconds = seconds.parse::<u64>().map_err(|_| USAGE)?;
                        if seconds == 0 {
                            return Err(USAGE.into());
                        }
                        idle = Some(std::time::Duration::from_secs(seconds));
                    }
                    _ => return Err(USAGE.into()),
                }
            }
            serve::reads::stream_is_current(stream)?;
            Ok(Command::Reads { state: state.ok_or(USAGE)?, settings, idle })
        }
        "send-files" => {
            let (mut state, mut settings, mut list, mut in_flight, mut batch, mut bulk, mut root) = (None, None, None, 8, 1000, false, None);
            let one = args[1..].iter().any(|flag| flag == "--one");
            let mut rest = args[1..].iter().filter(|flag| *flag != "--one");
            while let Some(flag) = rest.next() {
                match (flag.as_str(), rest.next()) {
                    ("--state", Some(folder)) => state = Some(PathBuf::from(folder)),
                    ("--settings", Some(file)) => settings = Some(PathBuf::from(file)),
                    ("--list", Some(file)) => list = Some(PathBuf::from(file)),
                    ("--root", Some(folder)) => root = Some(PathBuf::from(folder)),
                    ("--in-flight", Some(count)) => in_flight = count.parse().ok().filter(|count| (1..=64).contains(count)).ok_or(USAGE)?,
                    ("--batch", Some(count)) => batch = count.parse().ok().filter(|count| (1..=5_000).contains(count)).ok_or(USAGE)?,
                    ("--priority", Some(word)) => bulk = match word.as_str() { "bulk" => true, "interactive" => false, _ => return Err(USAGE.into()) },
                    _ => return Err(USAGE.into()),
                }
            }
            // Exactly one of a list and `--one`; `--one` is always interactive (someone waits on it).
            if one == list.is_some() || (one && bulk) || (!one && root.is_some()) {
                return Err(USAGE.into());
            }
            Ok(Command::Send { state: state.ok_or(USAGE)?, settings, list, in_flight, batch, bulk, root })
        }
        _ => Err(USAGE.into()),
    }
}

fn run(command: Command) -> Result<(), String> {
    match command {
        Command::Bind { show, state, settings } => {
            let settings = Settings::read_or_shipped(settings.as_deref()).map_err(|error| error.to_string())?;
            let store = Namespace::rows(&settings, &state).map_err(|error| error.to_string())?;
            live_namespace::account_files::bind::run(&store, &settings.account, show, &mut io::stdout()).map_err(|error| error.to_string())
        }
        Command::Shares { state, settings } => {
            let settings = Settings::read_or_shipped(settings.as_deref()).map_err(|error| error.to_string())?;
            serve::shares::run(&settings, &state).map_err(|error| error.to_string())
        }
        Command::Serve { state, settings, computer } => {
            let settings = Settings::read_or_shipped(settings.as_deref()).map_err(|error| error.to_string())?;
            let namespace = Arc::new(Namespace::open(&settings, &state, computer).map_err(|error| error.to_string())?);
            serve::mcp::serve(namespace, BufReader::new(io::stdin()), io::stdout())
        }
        Command::PrepareTotals { state, kept } => {
            std::fs::create_dir_all(&state).map_err(|error| error.to_string())?;
            let store = serve::rows::open(&kept, &state, false).map_err(|error| error.to_string())?;
            let started = std::time::Instant::now();
            let installed = store.prepare_totals().map_err(|error| error.to_string())?;
            println!("{}", serde_json::json!({"installed": installed, "seconds": started.elapsed().as_secs_f64()}));
            Ok(())
        }
        Command::Import { from, origin, state, kept, under, batch, look } => {
            // What the export makes is said first; with --look nothing is written.
            let (rows, found) = live_namespace::account_files::import_index::rows_of_export(&from, &origin, under.as_deref())?;
            println!("{}", serde_json::json!({"found": found, "rows": rows.len()}));
            if look {
                return Ok(());
            }
            std::fs::create_dir_all(&state).map_err(|error| error.to_string())?;
            let store = serve::rows::open(&kept, &state, false).map_err(|error| error.to_string())?;
            let (mut added, mut skipped) = (0, 0);
            for (at, group) in rows.chunks(batch).enumerate() {
                let done = store.add_new(group, "import-index:").map_err(|error| format!("batch {at} was not added: {error:?}"))?;
                added += done.added;
                skipped += done.skipped;
                live_namespace::quiet_eprintln!("import-index batch={at} rows={} added={} skipped={}", group.len(), done.added, done.skipped);
            }
            println!("{}", serde_json::json!({"added": added, "skipped": skipped}));
            Ok(())
        }
        Command::Reads { state, settings, idle } => {
            let settings = Settings::read_or_shipped(settings.as_deref()).map_err(|error| error.to_string())?;
            let namespace = Arc::new(Namespace::open(&settings, &state, Value::Null).map_err(|error| error.to_string())?);
            serve::reads::run(namespace, idle).map_err(|error| error.to_string())
        }
        Command::Send { state, settings, list, in_flight, batch, bulk, root } => {
            let settings = Settings::read_or_shipped(settings.as_deref())
                .map_err(|error| serve::sender_startup_refusal(serve::StartupStage::Settings, Some(&error)))?;
            let namespace = Arc::new(Namespace::open_for_sender(&settings, &state)
                .map_err(|error| serve::sender_startup_refusal(serve::StartupStage::Namespace, Some(error.as_ref())))?);
            let shared = settings.send_files.clone();
            let home = std::env::var_os("HOME").map(PathBuf::from)
                .ok_or_else(|| serve::sender_startup_refusal(serve::StartupStage::Home, None))?;
            let folder = home.join(shared.as_ref().map_or(".local/state/live-namespace/send-files-priority", |s| s.interactive_folder.as_str()));
            let priority = serve::send_files::Priority {
                bulk,
                queue: serve::send_files::Queue::new(folder.clone(), serve::settings::SendFiles::queue_of(shared.as_ref())),
                folder,
                bulk_in_flight_while_interactive: shared.as_ref().map_or(8, |s| s.bulk_in_flight_while_interactive),
                check: std::time::Duration::from_millis(shared.as_ref().map_or(500, |s| s.check_ms)),
                interactive_pieces: live_namespace::account_files::keep_bytes::Pieces {
                    bytes: shared.as_ref().map_or(4 << 20, |s| s.interactive_piece_bytes),
                    at_once: shared.as_ref().map_or(4, |s| s.interactive_pieces_at_once),
                },
                above_least: std::time::Duration::from_millis(shared.as_ref().map_or(100, |s| s.round_trip_above_least_ms)),
                least_bytes_per_second: shared.as_ref().map_or(256 * 1024, |s| s.bulk_least_bytes_per_second).max(1),
                pace: Arc::new(serve::send_files::Pace::default()),
            };
            match list {
                Some(list) => serve::send_files::run(namespace, &list, in_flight, batch, &priority),
                None => {
                    let roots = serve::settings::SendFiles::one_file_roots_of(shared.as_ref(), &home);
                    serve::send_files::one(&namespace, &priority, &roots, root.as_deref(), io::stdin().lock(), &mut io::stdout())
                }
            }
        }
        Command::Rows { state, kept } => {
            std::fs::create_dir_all(&state).map_err(|error| error.to_string())?;
            serve::rows::run(&kept, &state, BufReader::new(io::stdin()), io::stdout()).map_err(|error| error.to_string())
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse(&args).and_then(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(refusal) => {
            live_namespace::quiet_eprintln!("live-namespace: {refusal}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(text: &[&str]) -> Vec<String> {
        text.iter().map(|word| (*word).to_owned()).collect()
    }

    /// A Files stream older than the program serves (or one that names no version: every copy made before versions) is refused
    /// before the run opens anything, saying where the current stream is; the current one starts.
    #[test]
    fn serve_reads_refuses_a_stream_older_than_it_serves() {
        let least = serve::reads::least_stream_version();
        for old in [words(&["serve-reads", "--state", "/s"]), words(&["serve-reads", "--state", "/s", "--stream-version", &(least - 1).to_string()])] {
            let refused = parse(&old).err().expect("an old stream is refused");
            assert!(refused.contains("files-stream.mjs of Workshop main"), "{refused}");
        }
        assert!(matches!(parse(&words(&["serve-reads", "--state", "/s", "--stream-version", &least.to_string()])), Ok(Command::Reads { .. })));
        assert!(matches!(parse(&words(&["serve-reads", "--state", "/s", "--stream-version", &(least + 1).to_string()])), Ok(Command::Reads { .. })));
        let shared = parse(&words(&["serve-reads", "--state", "/s", "--stream-version", &least.to_string(), "--idle-seconds", "600"]));
        assert!(matches!(shared, Ok(Command::Reads { idle: Some(idle), .. }) if idle == std::time::Duration::from_secs(600)));
        assert!(matches!(parse(&words(&["serve-reads", "--state", "/s", "--stream-version", &least.to_string()])), Ok(Command::Reads { idle: None, .. })));
        assert!(parse(&words(&["serve-reads", "--state", "/s", "--stream-version", &least.to_string(), "--idle-seconds", "0"])).is_err());
    }

    #[test]
    fn mcp_takes_the_computer_the_engine_filled_last_and_refuses_one_without_an_id() {
        let filled = parse(&words(&["mcp", "--state", "/s", "--computer", r#"{"id":"computer-1","label":"Example Mac"}"#])).unwrap();
        assert!(matches!(filled, Command::Serve { computer, .. } if computer == serde_json::json!({"id": "computer-1", "label": "Example Mac"})));
        assert!(matches!(parse(&words(&["mcp", "--state", "/s"])).unwrap(), Command::Serve { computer: Value::Null, .. }));
        assert!(parse(&words(&["mcp", "--state", "/s", "--computer", r#"{"label":"Example Mac"}"#])).is_err());
        assert!(parse(&words(&["mcp", "--state", "/s", "--computer", "not json"])).is_err());
    }
}

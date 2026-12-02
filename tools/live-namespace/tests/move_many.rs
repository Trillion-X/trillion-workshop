// tests/move_many.rs
//
// Purpose: renaming many names at once (src/account_files/move_many.rs over src/store/many.rs) leaves the person's files as
// `move_names` one at a time leaves them: the same names in the same folders, each new name the same file and the same stable
// item as before, the old names gone, and each file listing its new names and not its old ones. A rename onto a name that
// already names another file is refused and changes nothing of it; one onto a name of the same file only drops the old name;
// one from a name that is not there is refused. Synthetic data only.

mod account_files_common;

use account_files_common::{account_files_over, call, write};
use live_namespace::account_files::move_many::{move_many, Moved};
use live_namespace::account_files::AccountFiles;
use live_namespace::store::{SqlStore, Store};
use serde_json::{json, Value};
use std::sync::Arc;

fn seeded() -> (AccountFiles, Arc<SqlStore>) {
    let sql = Arc::new(SqlStore::memory().unwrap());
    let store: Store = sql.clone();
    let (mut files, _, _) = account_files_over(store);
    write(&mut files, "/Inbox/a.mp4", b"clip a");
    write(&mut files, "/Inbox/sub/b.txt", b"note b");
    write(&mut files, "/Other/a2.mp4", b"clip a");
    write(&mut files, "/Other/taken.txt", b"note b");
    write(&mut files, "/2026-01-02/taken.txt", b"another note");
    (files, sql)
}

fn found(files: &mut AccountFiles, name: &str) -> Option<(String, Value)> {
    let answer = call(files, "find_file", json!({"name_or_identity": name})).ok()?;
    Some((answer["identity"].as_str()?.to_owned(), answer["item"].clone()))
}

fn listed(files: &mut AccountFiles, folder: &str) -> Vec<String> {
    let mut names: Vec<String> = call(files, "list_files", json!({"folder": folder})).unwrap()["names"].as_array().unwrap().iter().map(|row| row["name"].as_str().unwrap().to_owned()).collect();
    names.sort();
    names
}

const MOVES: [(&str, &str); 4] =
    [("/Inbox/a.mp4", "/2026-01-02/a.mp4"), ("/Inbox/sub/b.txt", "/2026-01-02/b.txt"), ("/Other/a2.mp4", "/2026-01-03/a2.mp4"), ("/Other/taken.txt", "/2026-01-02/taken.txt")];

#[test]
fn many_renames_at_once_leave_the_files_as_one_at_a_time_does() {
    let (mut one, _) = seeded();
    let (mut many, sql) = seeded();
    let before: Vec<Option<(String, Value)>> = MOVES.iter().map(|(from, _)| found(&mut many, from)).collect();
    for (from, to) in &MOVES[..3] {
        call(&mut one, "move_names", json!({"from": from, "to": to})).unwrap();
    }
    assert!(call(&mut one, "move_names", json!({"from": MOVES[3].0, "to": MOVES[3].1})).is_err(), "one at a time refuses a name of another file");

    let moves: Vec<(String, String)> = MOVES.iter().map(|(from, to)| ((*from).to_owned(), (*to).to_owned())).collect();
    let outcome = move_many(&sql, &moves, "2026-12-01T00:00:00.000Z", "test").unwrap();
    assert_eq!(outcome, [Moved::Moved, Moved::Moved, Moved::Moved, Moved::Refused("destination_names_another_file")]);

    for folder in ["/", "/2026-01-02", "/2026-01-03", "/Inbox", "/Inbox/sub", "/Other"] {
        assert_eq!(listed(&mut many, folder), listed(&mut one, folder), "folder {folder}");
    }
    for (at, (from, to)) in MOVES[..3].iter().enumerate() {
        assert_eq!(found(&mut many, to), before[at], "{to} is the same file and item as {from} was");
        assert_eq!(found(&mut many, to), found(&mut one, to));
        assert!(found(&mut many, from).is_none(), "{from} is gone");
    }
    assert_eq!(found(&mut many, "/Other/taken.txt"), before[3], "a refused rename changes nothing");
    let shown_many = call(&mut many, "show_file", json!({"name_or_identity": "/2026-01-02/a.mp4"})).unwrap();
    let shown_one = call(&mut one, "show_file", json!({"name_or_identity": "/2026-01-02/a.mp4"})).unwrap();
    assert_eq!(shown_many["names"], shown_one["names"], "the file lists the same names either way");
}

#[test]
fn a_rename_onto_a_name_of_the_same_file_drops_the_old_name_and_a_missing_name_is_refused() {
    let (mut many, sql) = seeded();
    let first = vec![("/Inbox/a.mp4".to_owned(), "/2026-01-02/a.mp4".to_owned())];
    assert_eq!(move_many(&sql, &first, "2026-12-01T00:00:00.000Z", "t1").unwrap(), [Moved::Moved]);
    let again = vec![
        ("/Other/a2.mp4".to_owned(), "/2026-01-02/a.mp4".to_owned()),
        ("/Inbox/nothing.mp4".to_owned(), "/2026-01-02/nothing.mp4".to_owned()),
    ];
    assert_eq!(move_many(&sql, &again, "2026-12-01T00:00:01.000Z", "t2").unwrap(), [Moved::AlreadyThere, Moved::Refused("not_found")]);
    assert!(found(&mut many, "/Other/a2.mp4").is_none());
    assert!(found(&mut many, "/2026-01-02/a.mp4").is_some());
    assert_eq!(move_many(&sql, &first, "2026-12-01T00:00:02.000Z", "t3").unwrap(), [Moved::Refused("not_found")], "asking again changes nothing");
}

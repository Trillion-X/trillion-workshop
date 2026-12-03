use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const INSTALL: &str = include_str!("install-approval-rule.sql");
const STATEMENTS: &str = include_str!("old-queries.json");
const HELD_NAME: &str = "test-connection";

fn run(command: &mut Command, input: &[u8]) -> Vec<u8> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start test process");
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

struct Database<'a> {
    container: &'a str,
    name: String,
    port: &'a str,
}

impl Database<'_> {
    fn psql(&self, database: &str, sql: &str) -> String {
        let mut command = Command::new("docker");
        command.args([
            "exec",
            "-i",
            self.container,
            "psql",
            "--no-psqlrc",
            "-XAtq",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            "postgres",
            "-d",
            database,
        ]);
        String::from_utf8(run(&mut command, sql.as_bytes())).unwrap()
    }

    fn sql(&self, sql: &str) -> String {
        self.psql(&self.name, sql)
    }

    fn fixture(&self) {
        self.psql("postgres", &format!("CREATE DATABASE {};", self.name));
        self.sql(INSTALL);
    }

    fn ask(&self, command: &[&Path], input: Value) -> Value {
        // Hold the test-only connection on fd 3 the way the tool container does.
        // Keep the URL out of argv and do not inherit a proxy for this localhost fixture.
        let mut process = Command::new("sh");
        process
            .args([
                "-c",
                "exec \"$@\" 3<<EOF\n$AUTO_KEEP_FIXTURE_CONNECTION\nEOF",
                "sh",
            ])
            .args(command)
            .env(
                "AUTO_KEEP_FIXTURE_CONNECTION",
                format!(
                    "postgresql://postgres@127.0.0.1:{}/{}",
                    self.port, self.name
                ),
            )
            .env_remove("HTTPS_PROXY");
        let input = serde_json::to_vec(&json!({"input": input, "cause": null})).unwrap();
        serde_json::from_slice(&run(&mut process, &input)).unwrap()
    }

    fn decisions(&self) -> Value {
        serde_json::from_str(&self.sql(
            "
            SELECT coalesce(jsonb_agg(
                to_jsonb(d) - 'id' - 'at'
                ORDER BY d.post_id, d.person, d.at, d.id
            ), '[]'::jsonb) FROM approval_decision d;
        ",
        ))
        .unwrap()
    }
}

impl Drop for Database<'_> {
    fn drop(&mut self) {
        if let Ok(output) = Command::new("docker")
            .args([
                "exec",
                self.container,
                "dropdb",
                "-U",
                "postgres",
                "--if-exists",
                &self.name,
            ])
            .output()
            && !output.status.success()
        {
            eprintln!("Could not remove disposable test database {}.", self.name);
        }
    }
}

fn old(database: &Database<'_>, adapter: &Path, statement: &str, params: Value) -> Value {
    database.ask(&[Path::new("node"), adapter, Path::new("--task-input")], json!({
        "credential_name": HELD_NAME, "statement_timeout_ms": 5000, "sql": statement, "params": params
    }))
}

fn new(database: &Database<'_>, adapter: &Path, action: &str, details: Value) -> Value {
    database.ask(&[Path::new(env!("CARGO_BIN_EXE_check-share-grant-approval")), adapter], json!({
        "credential_name": HELD_NAME, "statement_timeout_ms": 5000, "action": action, "details": details
    }))
}

fn recorded(answer: &Value) -> Option<&str> {
    answer["rows"][0]["decision_id"].as_str()
}

#[test]
#[ignore = "requires a disposable PostgreSQL container and the Workshop database runner"]
fn the_old_and_new_paths_agree_on_answers_and_persisted_decisions() {
    let container = std::env::var("AUTO_KEEP_TEST_POSTGRES_CONTAINER").unwrap();
    let port = std::env::var("AUTO_KEEP_TEST_POSTGRES_PORT").unwrap();
    assert_ne!(port.parse::<u16>().unwrap(), 0);
    let adapter = PathBuf::from(std::env::var_os("AUTO_KEEP_TEST_SQL_RUNNER").unwrap());
    assert!(adapter.is_file());
    let database = |side| Database {
        container: &container,
        port: &port,
        name: format!("auto_keep_{}_{side}", std::process::id()),
    };
    let legacy = database("legacy");
    let tool = database("tool");
    let both = |sql| {
        legacy.sql(sql);
        tool.sql(sql);
    };
    legacy.fixture();
    tool.fixture();
    let statements: Value = serde_json::from_str(STATEMENTS).unwrap();
    let find = statements["places"].as_str().unwrap();
    let consent = statements["other_people"]
        .as_str()
        .unwrap()
        .replace("{kinds_table}", "approval_kind");
    let decide = statements["ask_rule"]
        .as_str()
        .unwrap()
        .replace("{decision_table}", "public.approval_decision");

    let lookup = || {
        new(
            &tool,
            &adapter,
            "find-approver",
            json!({"label":"owner-places","role":"approvals"}),
        )
    };
    assert_eq!(
        old(&legacy, &adapter, find, json!(["owner-places"]))["rows"],
        json!([])
    );
    assert_eq!(lookup()["rows"], json!([]));
    both("INSERT INTO public.workspace_records VALUES ('owner-places',
        '{\"roles\":{\"approvals\":{\"credential_name\":\"decisions\",\"decision_table\":\"public.approval_decision\",\"approver\":\"owner\",\"own_actors\":[\"program\"]}}}');");
    let places = old(&legacy, &adapter, find, json!(["owner-places"]));
    let role = &places["rows"][0]["value"]["roles"]["approvals"];
    let expected = json!([{"credential_name":role["credential_name"], "decision_source":role["decision_table"],
        "approver":role["approver"],"own_actors":role["own_actors"]}]);
    assert_eq!(lookup()["rows"], expected);
    both("ALTER TABLE workspace_records ALTER COLUMN value TYPE text USING value::text;");
    assert_eq!(lookup()["rows"], expected);
    let places = old(&legacy, &adapter, find, json!(["owner-places"]));
    assert_eq!(
        serde_json::from_str::<Value>(places["rows"][0]["value"].as_str().unwrap()).unwrap()["roles"]
            ["approvals"],
        *role
    );

    let other = "another-person-consent";
    let check_consent = |expected: Value| {
        let before = old(&legacy, &adapter, &consent, json!([other]));
        let after = new(&tool, &adapter, "read-consent", json!({"kind":other}));
        assert_eq!(before, after);
        assert_eq!(after["rows"], expected);
    };
    check_consent(json!([]));
    both("INSERT INTO approval_kind VALUES ('another-person-consent', false);");
    check_consent(json!([{"auto":false}]));

    let ask = |subject: &str, kind: &str, covered: bool, writes: usize, reuse: Option<&str>| {
        let before = old(
            &legacy,
            &adapter,
            &decide,
            json!(["owner", "door-grant", subject, kind, subject]),
        );
        let after = new(
            &tool,
            &adapter,
            "record-decision",
            json!({
                "decision_source":"public.approval_decision", "approver":"owner",
                "scope":"door-grant", "subject":subject, "kind":kind
            }),
        );
        assert_eq!(before["rows"][0]["covered"], covered, "{subject}");
        for key in ["covered", "setting_id", "reason"] {
            assert_eq!(
                before["rows"][0][key], after["rows"][0][key],
                "{subject} {key}"
            );
        }
        assert_eq!(
            recorded(&before).is_some(),
            recorded(&after).is_some(),
            "{subject}"
        );
        if let Some(reused) = reuse {
            assert_eq!(recorded(&after), Some(reused));
        }
        assert_eq!(legacy.decisions(), tool.decisions(), "{subject}");
        assert_eq!(
            tool.decisions().as_array().unwrap().len(),
            writes,
            "{subject}"
        );
        if let Some(id) = recorded(&after) {
            assert!(
                id.bytes()
                    .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
            );
            // The two runs mint different UUIDs. The returned id must name this
            // run's real row, and every other persisted field must agree.
            for (db, result) in [(&legacy, &before), (&tool, &after)] {
                let id = recorded(result).unwrap();
                assert!(
                    id.bytes()
                        .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
                );
                assert_eq!(
                    db.sql(&format!(
                        "SELECT id::uuid FROM approval_decision WHERE id = '{id}';"
                    ))
                    .trim(),
                    id
                );
            }
        }
        recorded(&after).map(str::to_owned)
    };

    assert_eq!(ask("grant:site", "sharing.keep", false, 0, None), None);
    both("INSERT INTO approval_setting VALUES ('owner', '*', 'auto');");
    let standing = ask("grant:site", "sharing.keep", true, 1, None).unwrap();
    assert_eq!(
        ask("grant:site", "sharing.keep", true, 1, Some(&standing)),
        Some(standing.clone())
    );
    assert!(ask("sharing.list:*", "sharing.list", true, 2, None).is_some());
    assert!(ask("sharing.withdraw:site", "sharing.withdraw", true, 3, None).is_some());
    assert_eq!(ask("grant:friend", other, false, 3, None), None);
    both("UPDATE approval_kind SET auto = true;");
    check_consent(json!([{"auto":true}]));
    assert!(ask("grant:friend", other, true, 4, None).is_some());

    both("INSERT INTO approval_setting VALUES ('owner', 'door-grant', 'ask');");
    assert_eq!(ask("grant:site", "sharing.keep", false, 4, None), None);
    both("UPDATE approval_setting SET mode = 'auto' WHERE scope = 'door-grant';");
    let replacement = ask("grant:site", "sharing.keep", true, 5, None).unwrap();
    assert_ne!(
        replacement, standing,
        "a changed covering setting writes a fresh decision"
    );

    both("INSERT INTO approval_decision VALUES
          ('later-refusal', 'grant:site', 'owner', 'infinity', 'refused', 'manual', NULL, 'ask', NULL, 'owner');");
    assert_eq!(ask("grant:site", "sharing.keep", true, 6, None), None);
    both("INSERT INTO use_grants VALUES ('owner', 'grant:withdrawn', now(), now());");
    assert_eq!(ask("grant:withdrawn", "sharing.keep", false, 6, None), None);
}

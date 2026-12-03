use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, Write};
use std::process::{Command, Stdio};

const FIND_APPROVER: &str = include_str!("places.sql");
const READ_CONSENT: &str = include_str!("other-people.sql");
const RECORD_DECISION: &str = include_str!("ask-rule.sql");

#[derive(Deserialize)]
struct Request {
    credential_name: String,
    statement_timeout_ms: u64,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    content = "details",
    rename_all = "kebab-case",
    deny_unknown_fields
)]
enum Action {
    FindApprover {
        label: String,
        role: String,
    },
    ReadConsent {
        kind: String,
    },
    RecordDecision {
        decision_source: String,
        approver: String,
        scope: String,
        subject: String,
        kind: String,
    },
}

/// A plain identifier, optionally schema-qualified. Keep its original unquoted
/// meaning, including the server's handling of reserved words and length.
fn plain(name: &str) -> bool {
    let mut parts = name.split('.');
    let word = |part: &str| {
        let mut bytes = part.bytes();
        bytes
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte == b'_')
            && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    };
    parts.next().is_some_and(word) && parts.next().is_none_or(word) && parts.next().is_none()
}

impl Request {
    fn statement(&self) -> Result<Value, &'static str> {
        let (sql, params) = match &self.action {
            Action::FindApprover { label, .. } => {
                (FIND_APPROVER.trim_end().to_owned(), json!([label]))
            }
            Action::ReadConsent { kind } => (READ_CONSENT.trim_end().to_owned(), json!([kind])),
            Action::RecordDecision {
                decision_source,
                approver,
                scope,
                subject,
                kind,
            } => {
                if !plain(decision_source) {
                    return Err("The decision source must be a plain name.");
                }
                (
                    RECORD_DECISION
                        .trim_end()
                        .replace("{decision_table}", decision_source),
                    json!([approver, scope, subject, kind, subject]),
                )
            }
        };
        Ok(json!({
            "credential_name": self.credential_name,
            "statement_timeout_ms": self.statement_timeout_ms,
            "sql": sql,
            "params": params,
        }))
    }

    fn answer(&self, rows: Value) -> Result<Value, &'static str> {
        let Action::FindApprover { role, .. } = &self.action else {
            return Ok(rows);
        };
        let rows = rows["rows"]
            .as_array()
            .ok_or("The database returned no rows field.")?;
        // The old path used the first row. The store can hold either a JSON
        // object or a text column containing its JSON.
        let place = rows.first().and_then(|row| {
            let value = match &row["value"] {
                Value::String(text) => serde_json::from_str(text).ok()?,
                other => other.clone(),
            };
            let role = value.get("roles")?.get(role)?;
            let decision_source = role["decision_table"].as_str().filter(|name| plain(name))?;
            Some(json!({
                "credential_name": role["credential_name"],
                "decision_source": decision_source,
                "approver": role["approver"],
                "own_actors": role["own_actors"],
            }))
        });
        Ok(json!({"rows": place.into_iter().collect::<Vec<_>>() }))
    }
}

fn run() -> Result<(), &'static str> {
    let adapter = std::env::args_os()
        .nth(1)
        .ok_or("The database runner is missing.")?;
    let envelope: Value = serde_json::from_reader(io::stdin().lock())
        .map_err(|_| "The approval request is unreadable.")?;
    let request: Request = serde_json::from_value(envelope["input"].clone())
        .map_err(|_| "The approval request has the wrong fields.")?;
    let statement = request.statement()?;
    let mut child = Command::new("node")
        .arg(adapter)
        .arg("--task-input")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "The database runner could not start.")?;
    // The runner inherits the same held connection on fd 3, the tool's
    // contained network proxy and the write tag used by the original path.
    let body = json!({"input": statement, "cause": envelope["cause"]});
    let sent = child
        .stdin
        .take()
        .is_some_and(|input| serde_json::to_writer(input, &body).is_ok());
    let output = child
        .wait_with_output()
        .map_err(|_| "The database runner did not answer.")?;
    if !sent || !output.status.success() {
        return Err("The database runner did not finish the request.");
    }
    let rows =
        serde_json::from_slice(&output.stdout).map_err(|_| "The database answer is unreadable.")?;
    let answer = request.answer(rows)?;
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &answer)
        .map_err(|_| "The approval answer could not be written.")?;
    writeln!(out).map_err(|_| "The approval answer could not be written.")
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_decision_source_must_be_one_or_two_plain_names() {
        for name in ["decisions", "public.decisions_2", "_"] {
            assert!(plain(name), "{name}");
        }
        for name in [
            "", ".a", "a.", "a.b.c", "a;select", "A", "2a", "a\n", "a--", "a\"",
        ] {
            assert!(!plain(name), "{name}");
        }
    }

    #[test]
    fn an_owner_record_may_hold_json_or_text_but_must_name_a_valid_decision_source() {
        let ask = Request {
            credential_name: "owner-records".into(),
            statement_timeout_ms: 5000,
            action: Action::FindApprover {
                label: "owner-places".into(),
                role: "approvals".into(),
            },
        };
        let mut value = json!({"roles":{"approvals":{
            "credential_name": "decisions", "decision_table": "public.decisions", "approver": "owner",
            "own_actors": ["site"]
        }}});
        let expected = json!({"rows":[{"credential_name": "decisions", "decision_source": "public.decisions",
            "approver": "owner", "own_actors": ["site"]}]});
        for value in [value.clone(), json!(value.to_string())] {
            assert_eq!(
                ask.answer(json!({"rows":[{"value": value}]})).unwrap(),
                expected
            );
        }
        value["roles"]["approvals"]["decision_table"] = json!("a;select");
        for value in [value, json!("{"), json!(null)] {
            assert_eq!(
                ask.answer(json!({"rows":[{"value": value}]})).unwrap(),
                json!({"rows":[]})
            );
        }
    }

    #[test]
    fn a_caller_cannot_supply_a_statement_or_inject_a_decision_source() {
        let mut request = json!({"action":"record-decision", "credential_name":"decisions",
            "statement_timeout_ms":5000, "details":{"decision_source":"a;select",
            "approver":"owner","scope":"door-grant","subject":"grant:site","kind":"sharing.keep"}});
        let invalid: Request = serde_json::from_value(request.clone()).unwrap();
        assert!(invalid.statement().is_err());
        request["details"]["sql"] = json!("select 1");
        assert!(serde_json::from_value::<Request>(request).is_err());
    }
}

//! One JSON request on stdin, one JSON answer on stdout.
//!
//! Operations are the core's own functions: `bytes-to-sign`, `sign`, `admit`
//! and `verify`. A signature may be made anywhere (a vault, a hardware key)
//! over the bytes `bytes-to-sign` answers; `admit` and `verify` check it the
//! same way. The program reads no clock, opens no socket or store, and reads
//! the environment only for the one seed field a `sign` request names. A seed
//! value never appears in an answer.
use std::{
    io::{self, Read},
    path::PathBuf,
    process::ExitCode,
};

use serde::Deserialize;
use serde_json::{Value, json};
use signed_event_effects::{
    EventEffectError, EventPayload, RuleGraph, SignedEvent, SignedRuleGraph, canonical_bytes,
    evaluate_signed_event_effects, sign_event_payload, sign_rule_graph, verify_rule_graph,
};
use zeroize::Zeroizing;

/// The input bound of the stdin program this one replaces
/// (check-license-online src/bin/signed_commerce.rs:27, `MAX_REQUEST`).
const MAX_REQUEST: u64 = 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
enum Request {
    BytesToSign {
        #[serde(default)]
        payload: Option<EventPayload>,
        #[serde(default)]
        rules: Option<RuleGraph>,
    },
    Sign {
        signer_id: String,
        #[serde(default)]
        seed_file: Option<PathBuf>,
        #[serde(default)]
        seed_env_name: Option<String>,
        #[serde(default)]
        payload: Option<EventPayload>,
        #[serde(default)]
        rules: Option<RuleGraph>,
    },
    Admit {
        #[serde(default)]
        rules: Option<RuleGraph>,
        #[serde(default)]
        signed_rules: Option<SignedRuleGraph>,
        #[serde(default)]
        owner_public_key_hex: Option<String>,
        events: Vec<SignedEvent>,
    },
    Verify {
        #[serde(default)]
        rules: Option<RuleGraph>,
        #[serde(default)]
        signed_rules: Option<SignedRuleGraph>,
        #[serde(default)]
        owner_public_key_hex: Option<String>,
        events: Vec<SignedEvent>,
    },
}

struct Failure {
    code: &'static str,
    message: String,
}

impl From<EventEffectError> for Failure {
    fn from(error: EventEffectError) -> Self {
        Self {
            code: error.code(),
            message: error.to_string(),
        }
    }
}

fn invalid(message: impl Into<String>) -> Failure {
    Failure {
        code: "SIGNED_EVENT_EFFECTS_REQUEST_INVALID",
        message: message.into(),
    }
}

fn main() -> ExitCode {
    let answer = read_request().and_then(run);
    let (envelope, code) = match answer {
        Ok(result) => (json!({ "ok": true, "result": result }), ExitCode::SUCCESS),
        Err(failure) => (
            json!({ "ok": false, "error": { "code": failure.code, "message": failure.message } }),
            ExitCode::FAILURE,
        ),
    };
    println!("{envelope}");
    code
}

fn read_request() -> Result<Request, Failure> {
    let mut bytes = Vec::new();
    io::stdin()
        .take(MAX_REQUEST + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| invalid(format!("the request could not be read: {error}")))?;
    if bytes.len() as u64 > MAX_REQUEST {
        return Err(Failure {
            code: "SIGNED_EVENT_EFFECTS_REQUEST_TOO_LARGE",
            message: format!("the request is larger than {MAX_REQUEST} bytes"),
        });
    }
    serde_json::from_slice(&bytes).map_err(|error| invalid(error.to_string()))
}

fn run(request: Request) -> Result<Value, Failure> {
    match request {
        Request::BytesToSign { payload, rules } => {
            let bytes = match (payload, rules) {
                (Some(payload), None) => canonical_bytes(&payload)?,
                (None, Some(rules)) => canonical_bytes(&rules)?,
                _ => return Err(invalid("give exactly one of `payload` or `rules`")),
            };
            Ok(json!({ "bytes_hex": hex::encode(bytes) }))
        }
        Request::Sign {
            signer_id,
            seed_file,
            seed_env_name,
            payload,
            rules,
        } => {
            let seed = read_seed(seed_file, seed_env_name)?;
            match (payload, rules) {
                (Some(payload), None) => Ok(
                    json!({ "signed_event": sign_event_payload(&payload, signer_id, seed.trim())? }),
                ),
                (None, Some(rules)) => {
                    Ok(json!({ "signed_rules": sign_rule_graph(&rules, signer_id, seed.trim())? }))
                }
                _ => Err(invalid("sign exactly one of `payload` or `rules`")),
            }
        }
        Request::Admit {
            rules,
            signed_rules,
            owner_public_key_hex,
            events,
        }
        | Request::Verify {
            rules,
            signed_rules,
            owner_public_key_hex,
            events,
        } => {
            let evaluation = match (rules, signed_rules, owner_public_key_hex) {
                (Some(rules), None, None) => evaluate_signed_event_effects(&rules, &events)?,
                (None, Some(signed), Some(owner)) => {
                    evaluate_signed_event_effects(verify_rule_graph(&signed, &owner)?, &events)?
                }
                _ => {
                    return Err(invalid(
                        "give `rules`, or `signed_rules` with the `owner_public_key_hex` that must have signed them",
                    ));
                }
            };
            serde_json::to_value(evaluation).map_err(|error| invalid(error.to_string()))
        }
    }
}

/// Reads the seed from exactly one named source: an absolute file, or one
/// environment field whose name follows the original credential rule
/// (check-license-online src/commerce_client.rs:34-40).
fn read_seed(
    seed_file: Option<PathBuf>,
    seed_env_name: Option<String>,
) -> Result<Zeroizing<String>, Failure> {
    let unreadable = |message: String| Failure {
        code: "SIGNED_EVENT_EFFECTS_SIGNER_SEED_UNREADABLE",
        message,
    };
    match (seed_file, seed_env_name) {
        (Some(path), None) if path.is_absolute() => std::fs::read_to_string(&path)
            .map(Zeroizing::new)
            .map_err(|error| unreadable(format!("{}: {error}", path.display()))),
        (None, Some(name))
            if !name.is_empty()
                && !name.as_bytes()[0].is_ascii_digit()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') =>
        {
            std::env::var(&name)
                .map(Zeroizing::new)
                .map_err(|error| unreadable(format!("{name}: {error}")))
        }
        _ => Err(invalid(
            "name exactly one seed source: an absolute `seed_file` or a `seed_env_name` of letters, digits and underscores",
        )),
    }
}

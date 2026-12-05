// Generic signed-event admission helper.
//
// This binary signs an already-authored signed-event-effects payload with the
// canonical signed-event-effects signer, then submits it to Check License
// Online's normal /signed-events endpoint.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use bitfield_crypto::Multihash;
use clap::Parser;
use entitlement::Canonical;
use serde::Serialize;
use serde_json::{Map, Value};
use signed_event_effects::EventPayload;

use check_license_online::signed_event_admission::{
    admit_signed_events, sign_admission_request, SignedEventAdmissionHttpResponse,
};

const VALUE_SOURCE_KIND: &str = "signed-event-effects.value-source";

#[derive(Debug, Parser)]
#[command(about = "Sign and admit a generic signed-event-effects payload")]
struct Args {
    #[arg(long, env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_PAYLOAD_FILE")]
    payload: PathBuf,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_SIGNING_SEED_HEX_FILE")]
    signing_seed_hex_file: PathBuf,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_SIGNER_ID")]
    signer_id: String,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_AUTHORITY_URL")]
    authority_url: String,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ADMISSION_TIMEOUT_MS",
        default_value_t = 30000
    )]
    timeout_ms: u64,

    #[arg(long)]
    dry_run: bool,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let payload_bytes = std::fs::read(&args.payload)
        .with_context(|| format!("read signed-event payload at {}", args.payload.display()))?;
    let payload_json: Value =
        serde_json::from_slice(&payload_bytes).context("parse signed-event payload JSON")?;
    let resolved_payload_json = resolve_value_sources(payload_json)
        .context("resolve signed-event payload value sources")?;
    let payload: EventPayload = serde_json::from_value(resolved_payload_json)
        .context("parse resolved signed-event payload JSON")?;
    let signing_seed_hex = read_trimmed_file(&args.signing_seed_hex_file, "signing seed hex file")?;
    let request = sign_admission_request(&payload, &args.signer_id, &signing_seed_hex)?;
    let response = if args.dry_run {
        None
    } else {
        Some(admit_signed_events(&args.authority_url, &request, args.timeout_ms).await?)
    };
    let output = AdmitOutput {
        authority_status: response.as_ref().map(|item| item.authority_status),
        dry_run: args.dry_run,
        event_ids: request
            .events
            .iter()
            .map(|event| event.payload.event_id.clone())
            .collect(),
        ok: true,
        response: response.map(|item| item.response),
    };
    println!("{}", serde_json::to_string_pretty(&output)?);
    Ok(())
}

fn read_trimmed_file(path: &Path, label: &str) -> Result<String> {
    let value = std::fs::read_to_string(path)
        .with_context(|| format!("read {label} at {}", path.display()))?;
    Ok(value.trim().to_string())
}

fn resolve_value_sources(value: Value) -> Result<Value> {
    match value {
        Value::Array(items) => items
            .into_iter()
            .map(resolve_value_sources)
            .collect::<Result<Vec<_>>>()
            .map(Value::Array),
        Value::Object(object) if is_value_source_object(&object) => {
            resolve_declared_source(&object)
        }
        Value::Object(object) => object
            .into_iter()
            .map(|(key, value)| Ok((key, resolve_value_sources(value)?)))
            .collect::<Result<Map<_, _>>>()
            .map(Value::Object),
        scalar => Ok(scalar),
    }
}

fn is_value_source_object(object: &Map<String, Value>) -> bool {
    matches!(
        object.get("$kind"),
        Some(Value::String(kind)) if kind == VALUE_SOURCE_KIND
    )
}

fn resolve_declared_source(object: &Map<String, Value>) -> Result<Value> {
    let source = object
        .get("source")
        .with_context(|| format!("{VALUE_SOURCE_KIND} object is missing source"))?;
    let source = source
        .as_object()
        .with_context(|| format!("{VALUE_SOURCE_KIND}.source must be an object"))?;
    let kind = source_string(source, "kind")?;
    match kind.as_str() {
        "literal" => source
            .get("value")
            .cloned()
            .with_context(|| "literal value source is missing value"),
        "file_multihash" => {
            let path = source_string(source, "path")?;
            let bytes = std::fs::read(&path)
                .with_context(|| format!("read file_multihash source {path}"))?;
            Ok(Value::String(Multihash::hash(&bytes).to_code_hex()))
        }
        "canonical_multihash" => {
            let value = source
                .get("value")
                .cloned()
                .with_context(|| "canonical_multihash value source is missing value")?;
            let resolved =
                resolve_value_sources(value).context("resolve canonical_multihash value source")?;
            Ok(Value::String(canonical_value_hash(&resolved)?))
        }
        "json_pointer_value" => {
            let path = source_string(source, "path")?;
            let pointer = source_string(source, "pointer")?;
            read_json_pointer_value(&path, &pointer, "json_pointer_value")
        }
        "json_pointer_canonical_multihash" => {
            let path = source_string(source, "path")?;
            let pointer = source_string(source, "pointer")?;
            let target =
                read_json_pointer_value(&path, &pointer, "json_pointer_canonical_multihash")?;
            Ok(Value::String(canonical_value_hash(&target)?))
        }
        "join" => {
            let parts = source
                .get("parts")
                .and_then(Value::as_array)
                .with_context(|| "join value source requires parts array")?;
            let mut joined = String::new();
            for part in parts {
                let resolved = resolve_value_sources(part.clone())
                    .context("resolve join value source part")?;
                let string = resolved.as_str().with_context(|| {
                    format!("join value source parts must resolve to strings, got {resolved}")
                })?;
                joined.push_str(string);
            }
            Ok(Value::String(joined))
        }
        other => bail!("unsupported signed-event value source kind: {other}"),
    }
}

fn read_json_pointer_value(path: &str, pointer: &str, kind: &str) -> Result<Value> {
    let bytes = std::fs::read(path).with_context(|| format!("read {kind} source {path}"))?;
    let root: Value =
        serde_json::from_slice(&bytes).with_context(|| format!("parse {kind} source {path}"))?;
    let target = root
        .pointer(pointer)
        .with_context(|| format!("{kind} pointer {pointer} not found in {path}"))?;
    Ok(target.clone())
}

fn canonical_value_hash(value: &Value) -> Result<String> {
    let canonical = serde_json::to_vec(&Canonical::canonicalize_value(value))
        .context("serialize canonical JSON value")?;
    Ok(Multihash::hash(&canonical).to_code_hex())
}

fn source_string(source: &Map<String, Value>, key: &str) -> Result<String> {
    source
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned)
        .with_context(|| format!("value source requires non-empty string {key}"))
}

#[derive(Debug, Serialize)]
struct AdmitOutput {
    ok: bool,
    dry_run: bool,
    event_ids: Vec<String>,
    authority_status: Option<u16>,
    response: Option<serde_json::Value>,
}

#[allow(dead_code)]
fn _assert_response_is_serializable(_: &SignedEventAdmissionHttpResponse) {}

#[cfg(test)]
mod tests {
    use super::*;
    use entitlement::{CopyFileRef, CopyManifestFile, SignedCopyManifestFile};
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn resolves_file_multihash_value_source_from_exact_bytes() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"manifest bytes").unwrap();
        let expected = Multihash::hash(b"manifest bytes").to_code_hex();

        let resolved = resolve_value_sources(json!({
            "$kind": VALUE_SOURCE_KIND,
            "source": {
                "kind": "file_multihash",
                "path": file.path().to_str().unwrap()
            }
        }))
        .unwrap();

        assert_eq!(resolved, Value::String(expected));
    }

    #[test]
    fn resolves_nested_join_value_source() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"manifest bytes").unwrap();
        let expected_hash = Multihash::hash(b"manifest bytes").to_code_hex();

        let resolved = resolve_value_sources(json!({
            "event_id": {
                "$kind": VALUE_SOURCE_KIND,
                "source": {
                    "kind": "join",
                    "parts": [
                        {
                            "$kind": VALUE_SOURCE_KIND,
                            "source": {
                                "kind": "literal",
                                "value": "activation:"
                            }
                        },
                        "device:",
                        {
                            "$kind": VALUE_SOURCE_KIND,
                            "source": {
                                "kind": "file_multihash",
                                "path": file.path().to_str().unwrap()
                            }
                        }
                    ]
                }
            }
        }))
        .unwrap();

        assert_eq!(
            resolved,
            json!({
                "event_id": format!("activation:device:{expected_hash}")
            })
        );
    }

    #[test]
    fn resolves_canonical_multihash_after_nested_value_sources() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"manifest bytes").unwrap();
        let expected_file_hash = Multihash::hash(b"manifest bytes").to_code_hex();
        let expected = canonical_value_hash(&json!({
            "literal": "value",
            "nested": expected_file_hash,
        }))
        .unwrap();

        let resolved = resolve_value_sources(json!({
            "$kind": VALUE_SOURCE_KIND,
            "source": {
                "kind": "canonical_multihash",
                "value": {
                    "nested": {
                        "$kind": VALUE_SOURCE_KIND,
                        "source": {
                            "kind": "file_multihash",
                            "path": file.path().to_str().unwrap()
                        }
                    },
                    "literal": "value"
                }
            }
        }))
        .unwrap();

        assert_eq!(resolved, Value::String(expected));
    }

    #[test]
    fn resolves_json_pointer_canonical_multihash_from_selected_value() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(br#"{"outer":{"z":3,"a":1,"middle":{"b":2,"a":1}}}"#)
            .unwrap();
        let expected = Multihash::hash(br#"{"a":1,"b":2}"#).to_code_hex();

        let resolved = resolve_value_sources(json!({
            "$kind": VALUE_SOURCE_KIND,
            "source": {
                "kind": "json_pointer_canonical_multihash",
                "path": file.path().to_str().unwrap(),
                "pointer": "/outer/middle"
            }
        }))
        .unwrap();

        assert_eq!(resolved, Value::String(expected));
    }

    #[test]
    fn resolves_json_pointer_value_from_selected_value() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(br#"{"copy_manifest":{"created_at":"2026-05-25T00:00:00Z"}}"#)
            .unwrap();

        let resolved = resolve_value_sources(json!({
            "$kind": VALUE_SOURCE_KIND,
            "source": {
                "kind": "json_pointer_value",
                "path": file.path().to_str().unwrap(),
                "pointer": "/copy_manifest/created_at"
            }
        }))
        .unwrap();

        assert_eq!(resolved, Value::String("2026-05-25T00:00:00Z".to_string()));
    }

    #[test]
    fn resolves_copy_manifest_hash_from_canonical_inner_payload() {
        fn part(id: &str, bytes: &[u8]) -> CopyFileRef {
            CopyFileRef::from_bytes(id, bytes)
        }

        let copy_manifest = CopyManifestFile {
            schema: "bitfield.copy_manifest".to_string(),
            files_to_copy_id: "test-release".to_string(),
            sequence: 1,
            created_at: "2026-05-27T00:00:00Z".to_string(),
            engine_copy_files_ref: part("engine", b"engine"),
            runtime_kit_copy_files_ref: part("runtime-kit", b"runtime-kit"),
            package_set_file_refs: vec![part("package-set", b"package-set")],
            package_use_proof_refs: vec![part("package-use-proof", b"package-use-proof")],
            process_role_descriptor_refs: vec![],
            app_identity_ref: part("app-identity", b"app-identity"),
            activation_resource_ref: part("activation-resource", b"activation-resource"),
            required_commands_before_this_bitfield_app_opens_ref: part(
                "required-commands",
                b"required-commands",
            ),
            why_these_files_are_copied_ref: part(
                "why-these-files-are-copied",
                b"why-these-files-are-copied",
            ),
            package_edit_policy_ref: part("package-edit-policy", b"package-edit-policy"),
            redistribution_scope_ref: part("redistribution-scope", b"redistribution-scope"),
            records_kept_to_explain_these_files_to_copy_ref: part(
                "records-kept-to-explain-these-files-to-copy",
                b"records-kept-to-explain-these-files-to-copy",
            ),
            terms_for_copying_files_ref: part("copy-terms-pack", b"copy-terms-pack"),
        };
        let signing_seed_hex = "07".repeat(32);
        let signed_copy_manifest =
            SignedCopyManifestFile::sign(copy_manifest, &signing_seed_hex).unwrap();
        let expected = Multihash::hash(
            &signed_copy_manifest
                .copy_manifest
                .canonical_bytes()
                .unwrap(),
        )
        .to_code_hex();
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(
            serde_json::to_string_pretty(&signed_copy_manifest)
                .unwrap()
                .as_bytes(),
        )
        .unwrap();

        let resolved = resolve_value_sources(json!({
            "$kind": VALUE_SOURCE_KIND,
            "source": {
                "kind": "json_pointer_canonical_multihash",
                "path": file.path().to_str().unwrap(),
                // SignedCopyManifestFile serializes its inner manifest under
                // `signed_files_to_copy` (serde rename in entitlement b81da630;
                // `alias = "copy_manifest"` only aids deserialization of old data).
                "pointer": "/signed_files_to_copy"
            }
        }))
        .unwrap();

        assert_eq!(resolved, Value::String(expected));
    }
}

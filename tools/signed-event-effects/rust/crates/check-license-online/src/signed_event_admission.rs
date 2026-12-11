use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::Value;
use signed_event_effects::{sign_event_payload, EventPayload};

use crate::event_effect::SignedEventAdmissionRequest;

#[derive(Debug, Serialize)]
pub struct SignedEventAdmissionHttpResponse {
    pub authority_status: u16,
    pub response: Value,
}

pub fn sign_admission_request(
    payload: &EventPayload,
    signer_id: &str,
    signing_seed_hex: &str,
) -> Result<SignedEventAdmissionRequest> {
    let signer_id = signer_id.trim();
    if signer_id.is_empty() {
        bail!("signer id is required");
    }
    let signing_seed_hex = signing_seed_hex.trim();
    if signing_seed_hex.is_empty() {
        bail!("signing seed hex is required");
    }
    let signed_event = sign_event_payload(payload, signer_id, signing_seed_hex)
        .map_err(|error| anyhow!("sign signed-event payload: {error}"))?;
    Ok(SignedEventAdmissionRequest {
        events: vec![signed_event],
    })
}

pub async fn admit_signed_events(
    authority_base_url: &str,
    request: &SignedEventAdmissionRequest,
    timeout_ms: u64,
) -> Result<SignedEventAdmissionHttpResponse> {
    let timeout_ms = timeout_ms.max(1);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .context("build signed event admission HTTP client")?;
    admit_signed_events_with_client(authority_base_url, request, &client).await
}

/// Preserve the original admission wire contract while allowing an already
/// bound caller to enforce its origin/redirect/timeout policy on the POST too.
pub async fn admit_signed_events_with_client(
    authority_base_url: &str,
    request: &SignedEventAdmissionRequest,
    client: &reqwest::Client,
) -> Result<SignedEventAdmissionHttpResponse> {
    let authority_base_url = authority_base_url.trim().trim_end_matches('/');
    if authority_base_url.is_empty() {
        bail!("authority url is required");
    }
    if request.events.is_empty() {
        bail!("at least one signed event is required");
    }
    let response = client
        .post(format!("{authority_base_url}/signed-events"))
        .json(request)
        .send()
        .await
        .context("send signed event admission request")?;
    let status = response.status();
    let body = response.text().await.context("read admission response")?;
    if !status.is_success() {
        bail!(
            "signed event admission failed: status={} body={}",
            status.as_u16(),
            body
        );
    }
    let response = if body.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(&body).context("parse signed event admission response JSON")?
    };
    Ok(SignedEventAdmissionHttpResponse {
        authority_status: status.as_u16(),
        response,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use bitfield_crypto::Ed25519Signature;
    use chrono::Utc;
    use serde_json::json;
    use signed_event_effects::{
        evaluate_signed_event_effects, EventFact, RuleGraph, SignerAuthority,
    };

    use super::*;

    #[test]
    fn sign_admission_request_uses_signed_event_effects_signature_primitive() {
        let private_key_hex = hex::encode([7u8; 32]);
        let public_key_hex = Ed25519Signature::public_key_from_private(&private_key_hex).unwrap();
        let payload = EventPayload {
            event_id: "event-a".to_string(),
            namespace: "commerce".to_string(),
            occurred_at: Utc::now(),
            idempotency_key: "event-a".to_string(),
            supersedes: vec![],
            facts: vec![EventFact {
                fact_id: "event-a:fact".to_string(),
                subject: "subject-a".to_string(),
                relation: "relation-a".to_string(),
                object: "object-a".to_string(),
                attributes: BTreeMap::from([("key".to_string(), json!("value"))]),
            }],
        };

        let request = sign_admission_request(&payload, "operator", &private_key_hex).unwrap();
        let graph = RuleGraph {
            authorities: vec![SignerAuthority {
                signer_id: "operator".to_string(),
                public_key_hex,
                namespaces: vec!["commerce".to_string()],
            }],
            reject: vec![],
            emit: vec![],
        };
        let evaluation = evaluate_signed_event_effects(&graph, &request.events).unwrap();

        assert_eq!(request.events.len(), 1);
        assert!(evaluation.event_hashes.contains_key("event-a"));
    }
}

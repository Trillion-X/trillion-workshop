//! Private server caller of the original Rust authority. The public checkout
//! never supplies a signer, authority URL, key path, or unverified provider row.
//! This owner signs with the original primitive and checks actual service replies.
use std::{path::PathBuf, time::Duration};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use signed_event_effects::{EffectRecord, Evaluation, EventPayload};
use url::Url;

use crate::commerce_contract::{self, EstablishedIdentity, QuoteReceipt, ReserveOrder, VerifiedPaymentEvent};
use crate::commerce_access::{AccessInput, held_access_from_effects};
use crate::signed_event_admission::{admit_signed_events_with_client, sign_admission_request};

#[derive(Debug, Clone)]
pub struct CommerceClientConfig {
    pub authority_url: String,
    pub signer_id: String,
    pub namespace: String,
    pub credential: SigningCredential,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone)]
pub enum SigningCredential {
    File(PathBuf),
    /// The existing server key injector supplies the value. Only its already
    /// reviewed field name is configured here; no secret enters the request.
    EnvironmentField(String),
}

impl SigningCredential {
    fn valid(&self) -> bool {
        match self {
            Self::File(path) => path.is_absolute(),
            Self::EnvironmentField(name) => !name.is_empty() && name.bytes().all(|byte|
                byte.is_ascii_alphanumeric() || byte == b'_') && !name.as_bytes()[0].is_ascii_digit(),
        }
    }
    fn read(&self) -> Result<String> {
        match self {
            Self::File(path) => std::fs::read_to_string(path).context("read the bound original signed-event credential"),
            Self::EnvironmentField(name) => std::env::var(name).context("read the bound original key-injector field"),
        }
    }
}

pub struct CommerceClient {
    config: CommerceClientConfig,
    authority: Url,
    http: reqwest::Client,
}

#[derive(Debug, Deserialize)]
struct AdmissionAnswer { evaluation: Evaluation }

#[derive(Debug, Deserialize, Serialize)]
pub struct EffectsAnswer {
    pub effects: Vec<EffectRecord>,
    pub event_hashes: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmitPayment {
    pub event: VerifiedPaymentEvent,
    pub receipt: QuoteReceipt,
    pub identity: EstablishedIdentity,
    #[serde(default)] pub related_payments: Vec<VerifiedPaymentEvent>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum CommerceRequest {
    ReserveOrder { input: ReserveOrder },
    AuthenticateReservation { receipt: QuoteReceipt },
    AdmitVerifiedPayment { input: AdmitPayment },
    ReadEffects { identity: EstablishedIdentity },
    HeldAccess { identity: EstablishedIdentity, access: AccessInput },
}

impl CommerceClient {
    pub fn new(config: CommerceClientConfig) -> Result<Self> {
        let authority = Url::parse(config.authority_url.trim()).context("parse the bound original authority URL")?;
        let local_http = authority.scheme() == "http" && authority.host_str().map(|host| {
            host == "localhost" || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>()
                .map(|ip| ip.is_loopback()).unwrap_or(false)
        }).unwrap_or(false);
        if authority.scheme() != "https" && !local_http
            || authority.host_str().is_none() || !authority.username().is_empty()
            || authority.password().is_some() || authority.query().is_some() || authority.fragment().is_some()
            || !authority.path().trim_matches('/').is_empty()
            || config.signer_id.trim().is_empty() || config.namespace.trim().is_empty()
            || !config.credential.valid() || config.timeout_ms == 0 {
            bail!("bind the original authority origin, signer, namespace and existing protected credential source explicitly");
        }
        // Keep inherited proxy and trust configuration. Do not follow a response
        // to a different origin or disable the computer's network controls.
        let http = reqwest::Client::builder()
            .timeout(Duration::from_millis(config.timeout_ms))
            .redirect(reqwest::redirect::Policy::none()).build()
            .context("build the original authority reader")?;
        Ok(Self { config, authority, http })
    }

    async fn admit(&self, payload: &EventPayload) -> Result<Evaluation> {
        // Only this Rust process reads the existing bound credential source.
        // The seed is never returned, placed in argv, or logged.
        let seed = self.config.credential.read()?;
        let request = sign_admission_request(payload, &self.config.signer_id, seed.trim())?;
        let response = admit_signed_events_with_client(self.authority.as_str(), &request, &self.http).await?;
        let answer: AdmissionAnswer = serde_json::from_value(response.response)
            .context("read the original authority's admission evaluation")?;
        Ok(answer.evaluation)
    }

    async fn effects(&self, subject: &str, kind: Option<&str>) -> Result<EffectsAnswer> {
        let mut url = self.authority.join("effects")?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("subject", subject);
            if let Some(kind) = kind { query.append_pair("kind", kind); }
        }
        let response = self.http.get(url).send().await.context("read the original authority's scoped effects")?;
        if !response.status().is_success() {
            bail!("the original authority effect reader returned status {}", response.status().as_u16());
        }
        let answer: EffectsAnswer = response.json().await.context("parse the original authority effects")?;
        if answer.effects.iter().any(|effect| effect.subject.as_deref() != Some(subject)
            || kind.map(|kind| effect.kind != kind).unwrap_or(false)) {
            bail!("the original authority returned effects outside the requested account and kind");
        }
        Ok(answer)
    }

    pub async fn reserve_order(&self, input: &ReserveOrder) -> Result<QuoteReceipt> {
        let payload = commerce_contract::quote_payload(input, &self.config.namespace)?;
        let evaluation = self.admit(&payload).await?;
        commerce_contract::quote_receipt(&payload, &evaluation)
    }

    pub async fn authenticate_reservation(&self, receipt: &QuoteReceipt) -> Result<EffectsAnswer> {
        // Validating the receipt shape happens before the network request too;
        // supplied metadata never selects an arbitrary authority or URL.
        if receipt.quote_reservation_id != commerce_contract::reservation_id(&receipt.attempt_id)
            || receipt.subject.is_empty() || receipt.subject.len() > 4096 {
            bail!("quote_changed: the provider receipt does not name an admitted quote");
        }
        let answer = self.effects(&receipt.subject, Some("quote_reservation")).await?;
        if answer.event_hashes.get(&receipt.quote_reservation_id) != Some(&receipt.policy_hash) {
            bail!("quote_changed: the admitted event identity differs from the provider receipt");
        }
        let selected = commerce_contract::authenticate_reservation(receipt, &answer.effects)?
            .into_iter().cloned().collect();
        Ok(EffectsAnswer { effects: selected, event_hashes: std::collections::BTreeMap::from([
            (receipt.quote_reservation_id.clone(), receipt.policy_hash.clone()),
        ]) })
    }

    pub async fn admit_verified_payment(&self, input: &AdmitPayment) -> Result<Evaluation> {
        let reservation = self.authenticate_reservation(&input.receipt).await?;
        let payload = commerce_contract::payment_payload_with_related(&input.event, &input.receipt,
            &reservation.effects, &input.identity, &self.config.namespace, &input.related_payments)?;
        let evaluation = self.admit(&payload).await?;
        commerce_contract::verify_payment_projection(&payload, &evaluation)?;
        Ok(evaluation)
    }

    pub async fn read_effects(&self, identity: &EstablishedIdentity) -> Result<EffectsAnswer> {
        commerce_contract::validate_identity(identity)?;
        self.effects(&identity.account_id, None).await
    }

    pub async fn held_access(&self, identity: &EstablishedIdentity, mut access: AccessInput) -> Result<Value> {
        let answer = self.read_effects(identity).await?;
        // The signed path cannot request the permissive legacy cross-subject
        // fold. All effects came from the original authority's scoped read.
        access.require_subject_scope = true;
        access.include_effect_grants = true;
        held_access_from_effects(&identity.account_id, &answer.effects, &access)
    }

    pub async fn dispatch(&self, request: CommerceRequest) -> Result<Value> {
        match request {
            CommerceRequest::ReserveOrder { input } => Ok(serde_json::to_value(self.reserve_order(&input).await?)?),
            CommerceRequest::AuthenticateReservation { receipt } => {
                let answer = self.authenticate_reservation(&receipt).await?;
                Ok(json!({ "receipt": receipt, "effects": answer.effects }))
            },
            CommerceRequest::AdmitVerifiedPayment { input } => {
                Ok(json!({ "evaluation": self.admit_verified_payment(&input).await? }))
            },
            CommerceRequest::ReadEffects { identity } => Ok(serde_json::to_value(self.read_effects(&identity).await?)?),
            CommerceRequest::HeldAccess { identity, access } => self.held_access(&identity, access).await,
        }
    }
}

/// Original authority idempotency refusals tell the existing cart to start a
/// fresh attempt. Transport failures keep the attempt unchanged for safe retry.
pub fn error_code(error: &anyhow::Error) -> &'static str {
    let message = format!("{error:#}");
    if message.contains("quote_changed:") || message.contains("SIGNED_EVENT_EFFECTS_IDEMPOTENCY_CONFLICT")
        || message.contains("SIGNED_EVENT_EFFECTS_EVENT_ID_DUPLICATE")
        || message.contains("signed event event_id already exists with different payload:") {
        "quote_changed"
    } else { "signed_commerce_refused" }
}

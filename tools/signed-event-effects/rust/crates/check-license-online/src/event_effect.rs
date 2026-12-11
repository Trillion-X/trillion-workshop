use serde::{Deserialize, Serialize};
use signed_event_effects::{EffectRecord, Evaluation, SignedEvent};

use crate::event_effect_store::AppendReceipt;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SignedEventAdmissionRequest {
    pub events: Vec<SignedEvent>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SignedEventAdmissionResponse {
    pub receipts: Vec<AppendReceipt>,
    pub evaluation: Evaluation,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EffectQuery {
    pub kind: Option<String>,
    pub subject: Option<String>,
    pub object: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EffectQueryResponse {
    pub effects: Vec<EffectRecord>,
    /// Identities only for the source events of the returned effects. This lets
    /// a private commerce client authenticate the provider-kept event receipt
    /// without exposing accepted raw event payloads or another account's state.
    pub event_hashes: std::collections::BTreeMap<String, String>,
}

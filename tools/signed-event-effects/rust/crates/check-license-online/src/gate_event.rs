use std::sync::Mutex;

use bitfield_crypto::Multihash;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GateDecision {
    Granted,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GateRequestEvent {
    pub request_id: String,
    pub account_hash: Option<String>,
    pub policy_hash: Option<String>,
    pub event_kind: String,
    pub activation_id: Option<String>,
    pub meter_unit_id: Option<String>,
    pub attribution_event_id: Option<String>,
    pub lifecycle_event_id: Option<String>,
    pub quote_reservation_id: Option<String>,
    pub event_ids: Vec<String>,
    pub accepted_event_count_after_append: Option<u64>,
    pub decision: GateDecision,
    pub denial_code: Option<String>,
    pub lease_expiration: Option<String>,
}

impl GateRequestEvent {
    pub fn new(request_id: impl Into<String>, event_kind: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            account_hash: None,
            policy_hash: None,
            event_kind: event_kind.into(),
            activation_id: None,
            meter_unit_id: None,
            attribution_event_id: None,
            lifecycle_event_id: None,
            quote_reservation_id: None,
            event_ids: Vec::new(),
            accepted_event_count_after_append: None,
            decision: GateDecision::Granted,
            denial_code: None,
            lease_expiration: None,
        }
    }
}

pub trait GateEventRecorder: Send + Sync {
    fn record(&self, event: GateRequestEvent);
}

#[derive(Debug, Default)]
pub struct TracingGateEventRecorder;

impl TracingGateEventRecorder {
    pub fn new() -> Self {
        Self
    }
}

impl GateEventRecorder for TracingGateEventRecorder {
    fn record(&self, event: GateRequestEvent) {
        let event_json = serde_json::to_string(&event)
            .unwrap_or_else(|error| format!(r#"{{"serialization_error":"{error}"}}"#));
        tracing::info!(
            target: "check_license_online.gate_request",
            gate_event = %event_json,
            "check_license_online_gate_request"
        );
    }
}

#[derive(Debug, Default)]
pub struct InMemoryGateEventRecorder {
    events: Mutex<Vec<GateRequestEvent>>,
}

impl InMemoryGateEventRecorder {
    pub fn events(&self) -> Vec<GateRequestEvent> {
        self.events
            .lock()
            .expect("gate event recorder poisoned")
            .clone()
    }
}

impl GateEventRecorder for InMemoryGateEventRecorder {
    fn record(&self, event: GateRequestEvent) {
        self.events
            .lock()
            .expect("gate event recorder poisoned")
            .push(event);
    }
}

pub fn account_hash(account_id: &str) -> String {
    Multihash::hash(account_id.as_bytes()).to_code_hex()
}

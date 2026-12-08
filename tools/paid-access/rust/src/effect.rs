//! One effect row as the fold and the contract read it. Whoever admitted it
//! (a signed-event core, a payment projection, a hand-written grant) is not
//! read here; fields other than these are ignored.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Effect {
    pub effect_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<String>,
    #[serde(default)]
    pub material: Map<String, Value>,
    #[serde(default)]
    pub source_event_ids: Vec<String>,
}

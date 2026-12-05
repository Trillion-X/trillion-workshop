// crates/entitlement/src/revocation.rs
//
// Generic revocation response table. The crate owns validation and lookup.
// Signed policy data owns event names and business meaning.

use std::collections::HashSet;

use crate::error::{EntitlementError, Result};
use crate::manifest::{MachineState, RevocationResponse, RevocationTable};

impl RevocationTable {
    pub fn new(schema_version: impl Into<String>, responses: Vec<RevocationResponse>) -> Self {
        Self {
            schema_version: schema_version.into(),
            responses,
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.schema_version.trim().is_empty() {
            return Err(EntitlementError::invalid_format(
                "revocation table schema_version must not be empty",
            ));
        }

        let mut seen = HashSet::new();
        for response in &self.responses {
            if response.event_id.trim().is_empty() {
                return Err(EntitlementError::invalid_format(
                    "revocation response event_id must not be empty",
                ));
            }

            let key = (response.event_id.clone(), response.machine_state);
            if !seen.insert(key) {
                return Err(EntitlementError::invalid_format(
                    "revocation table must not contain duplicate event_id + machine_state rows",
                ));
            }
        }

        Ok(())
    }

    /// Look up the action for a specific data-defined event and machine state.
    pub fn lookup(&self, event_id: &str, state: MachineState) -> Option<&RevocationResponse> {
        self.responses
            .iter()
            .find(|r| r.event_id == event_id && r.machine_state == state)
    }

    /// Serialize to JSON string.
    pub fn to_json_string(&self) -> Result<String> {
        serde_json::to_string_pretty(self).map_err(|e| {
            EntitlementError::signature_invalid(format!(
                "Failed to serialize revocation table: {}",
                e
            ))
        })
    }

    /// Parse from JSON string and validate the generic table shape.
    pub fn from_json_string(json: &str) -> Result<Self> {
        let table: Self = serde_json::from_str(json).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to parse revocation table: {}", e))
        })?;
        table.validate()?;
        Ok(table)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{RevocationAction, RevocationResponse};

    fn response(event_id: &str, machine_state: MachineState) -> RevocationResponse {
        RevocationResponse {
            event_id: event_id.to_string(),
            machine_state,
            action: RevocationAction::ContinueUntilExpiry {
                boundary: "next_signed_boundary".to_string(),
                renewal_denied: true,
            },
            notes: None,
        }
    }

    fn table() -> RevocationTable {
        RevocationTable::new(
            "1.0.0",
            vec![
                response("grant_not_renewable", MachineState::NewInstall),
                response("grant_not_renewable", MachineState::Online),
                response("credential_rotated", MachineState::Online),
            ],
        )
    }

    #[test]
    fn validates_data_defined_event_ids() {
        let table = table();
        assert!(table.validate().is_ok());
        assert!(matches!(
            table
                .lookup("grant_not_renewable", MachineState::Online)
                .unwrap()
                .action,
            RevocationAction::ContinueUntilExpiry { .. }
        ));
    }

    #[test]
    fn validate_rejects_empty_schema_version() {
        let table = RevocationTable::new("", vec![]);
        assert!(table.validate().is_err());
    }

    #[test]
    fn validate_rejects_empty_event_id() {
        let table = RevocationTable::new("1.0.0", vec![response("", MachineState::Online)]);
        assert!(table.validate().is_err());
    }

    #[test]
    fn validate_rejects_duplicate_event_state_pair() {
        let table = RevocationTable::new(
            "1.0.0",
            vec![
                response("grant_not_renewable", MachineState::Online),
                response("grant_not_renewable", MachineState::Online),
            ],
        );
        assert!(table.validate().is_err());
    }

    #[test]
    fn serialize_deserialize_roundtrip_validates() {
        let table = table();
        let json = table.to_json_string().unwrap();
        let parsed = RevocationTable::from_json_string(&json).unwrap();
        assert_eq!(parsed.responses.len(), 3);
        assert!(parsed
            .lookup("credential_rotated", MachineState::Online)
            .is_some());
    }

    #[test]
    fn lookup_nonexistent_returns_none() {
        let table = table();
        assert!(table
            .lookup("missing_event", MachineState::Online)
            .is_none());
    }
}

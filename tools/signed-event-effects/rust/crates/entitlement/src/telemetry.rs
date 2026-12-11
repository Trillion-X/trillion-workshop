// crates/entitlement/src/telemetry.rs
//
// Opt-In Telemetry Module
//
// Purpose:
// Collects anonymized, non-blocking telemetry about engine boots.
// Telemetry is NEVER sent without explicit opt-in by the customer.
// No telemetry data ever blocks functionality — it is fire-and-forget.
//
// Data Model:
// - TelemetryConfig: Controls whether telemetry is enabled + endpoint (defaults disabled)
// - TelemetryEvent: A single anonymized boot event (version, platform, boot_count)
// - TelemetrySendResult: Outcome of a telemetry send attempt
//
// Security & Privacy:
// - No customer ID, license key, IP address, or PII collected
// - No usage patterns, feature usage, or error details
// - Only: engine version, platform, monotonic boot counter, schema version, timestamp
// - Disabled by default — customers must explicitly opt in
// - Network errors do NOT block boot — telemetry is non-critical fire-and-forget

use serde::{Deserialize, Serialize};

/// Telemetry configuration — controls what the engine reports.
///
/// Defaults to disabled. Customer must explicitly opt in.
/// Even when enabled, only anonymized aggregate data is collected.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TelemetryConfig {
    /// Whether telemetry is enabled. Default: false.
    pub enabled: bool,
    /// Telemetry endpoint URL. Default: None (uses built-in default when enabled).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
}

impl TelemetryConfig {
    /// Check if telemetry should be emitted.
    pub fn should_emit(&self) -> bool {
        self.enabled
    }

    /// Get the endpoint URL (default or custom).
    ///
    /// Returns None if telemetry is disabled or if enabled but no custom endpoint configured.
    pub fn effective_endpoint(&self) -> Option<&str> {
        if !self.enabled {
            return None;
        }
        self.endpoint.as_deref()
    }
}

/// A single telemetry event — anonymized boot report.
///
/// Contains ONLY aggregate, non-identifying information:
/// - Engine version (which version is deployed)
/// - Platform (wasm or native)
/// - Boot count (how many times the engine has been initialized)
/// - Schema version (what entitlement schema is in use)
///
/// Does NOT contain:
/// - Customer ID, license key, organization name
/// - IP address, user agent, geolocation
/// - Usage patterns, feature usage, error details
/// - Any personally identifiable information
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TelemetryEvent {
    /// Event type: "boot" — extensible for future event types
    pub event_type: String,
    /// Engine semantic version (e.g., "1.2.3")
    pub engine_version: String,
    /// Platform identifier: "wasm32" or target triple for native
    pub platform: String,
    /// Monotonic boot counter (incremented on each boot() call)
    pub boot_count: u64,
    /// Entitlement schema version (e.g., "1.0.0" or "2.0.0")
    pub schema_version: String,
    /// ISO 8601 UTC timestamp of this event
    pub timestamp: String,
}

impl TelemetryEvent {
    /// Create a boot telemetry event.
    pub fn boot(
        engine_version: &str,
        platform: &str,
        boot_count: u64,
        schema_version: &str,
    ) -> Self {
        Self {
            event_type: "boot".to_string(),
            engine_version: engine_version.to_string(),
            platform: platform.to_string(),
            boot_count,
            schema_version: schema_version.to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
        }
    }

    /// Serialize to JSON bytes for sending.
    pub fn to_json_bytes(&self) -> Result<Vec<u8>, serde_json::Error> {
        serde_json::to_vec(self)
    }
}

/// Result of attempting to send telemetry.
///
/// Fire-and-forget: the caller does NOT wait for or check this result
/// in the boot() path. It exists for testing and logging only.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TelemetrySendResult {
    /// Telemetry was sent successfully
    Sent,
    /// Telemetry is disabled — nothing was sent
    Disabled,
    /// Network error — telemetry was not sent (non-blocking)
    NetworkError { message: String },
    /// Endpoint not configured — telemetry was not sent
    NoEndpoint,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_config_default_disabled() {
        let config = TelemetryConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.endpoint, None);
    }

    #[test]
    fn test_config_should_emit_disabled() {
        let config = TelemetryConfig::default();
        assert!(!config.should_emit());
    }

    #[test]
    fn test_config_should_emit_enabled() {
        let config = TelemetryConfig {
            enabled: true,
            endpoint: None,
        };
        assert!(config.should_emit());
    }

    #[test]
    fn test_config_effective_endpoint_disabled() {
        let config = TelemetryConfig {
            enabled: false,
            endpoint: Some("https://telemetry.example.com".to_string()),
        };
        assert_eq!(config.effective_endpoint(), None);
    }

    #[test]
    fn test_config_effective_endpoint_enabled_no_custom() {
        let config = TelemetryConfig {
            enabled: true,
            endpoint: None,
        };
        assert_eq!(config.effective_endpoint(), None);
    }

    #[test]
    fn test_config_effective_endpoint_enabled_custom() {
        let endpoint_url = "https://telemetry.example.com";
        let config = TelemetryConfig {
            enabled: true,
            endpoint: Some(endpoint_url.to_string()),
        };
        assert_eq!(config.effective_endpoint(), Some(endpoint_url));
    }

    #[test]
    fn test_event_boot_creation() {
        let event = TelemetryEvent::boot("1.2.3", "wasm32", 42, "1.0.0");
        assert_eq!(event.event_type, "boot");
        assert_eq!(event.engine_version, "1.2.3");
        assert_eq!(event.platform, "wasm32");
        assert_eq!(event.boot_count, 42);
        assert_eq!(event.schema_version, "1.0.0");
        // Verify timestamp is RFC3339 format (contains 'T' and UTC offset)
        assert!(event.timestamp.contains('T'));
        // RFC3339 format ends with either Z or +00:00 (chrono uses +00:00)
        assert!(event.timestamp.contains('Z') || event.timestamp.contains("+00:00"));
    }

    #[test]
    fn test_event_boot_no_pii() {
        let event = TelemetryEvent::boot("1.2.3", "wasm32", 1, "1.0.0");
        // Serialize to JSON to verify no PII fields exist
        let json_str = serde_json::to_string(&event).expect("serialization failed");
        // These fields MUST NOT appear in the event
        assert!(!json_str.contains("customer_id"));
        assert!(!json_str.contains("license_key"));
        assert!(!json_str.contains("ip_address"));
        assert!(!json_str.contains("user_agent"));
        assert!(!json_str.contains("geolocation"));
    }

    #[test]
    fn test_event_serialization_roundtrip() {
        let event = TelemetryEvent::boot("2.0.0", "x86_64-unknown-linux-gnu", 100, "2.0.0");
        let json_bytes = event.to_json_bytes().expect("serialization failed");
        let deserialized: TelemetryEvent =
            serde_json::from_slice(&json_bytes).expect("deserialization failed");
        assert_eq!(deserialized.event_type, event.event_type);
        assert_eq!(deserialized.engine_version, event.engine_version);
        assert_eq!(deserialized.platform, event.platform);
        assert_eq!(deserialized.boot_count, event.boot_count);
        assert_eq!(deserialized.schema_version, event.schema_version);
        assert_eq!(deserialized.timestamp, event.timestamp);
    }

    #[test]
    fn test_send_result_variants() {
        // Verify all TelemetrySendResult variants serialize/deserialize correctly
        let variants = vec![
            TelemetrySendResult::Sent,
            TelemetrySendResult::Disabled,
            TelemetrySendResult::NetworkError {
                message: "Connection timeout".to_string(),
            },
            TelemetrySendResult::NoEndpoint,
        ];

        for variant in variants {
            let json = serde_json::to_string(&variant).expect("serialization failed");
            let deserialized: TelemetrySendResult =
                serde_json::from_str(&json).expect("deserialization failed");
            let original_json = serde_json::to_string(&variant).unwrap();
            let roundtrip_json = serde_json::to_string(&deserialized).unwrap();
            assert_eq!(original_json, roundtrip_json);
        }
    }

    #[test]
    fn test_config_serialization() {
        let config = TelemetryConfig {
            enabled: true,
            endpoint: Some("https://telemetry.example.com".to_string()),
        };
        let json = serde_json::to_string(&config).expect("serialization failed");
        let deserialized: TelemetryConfig =
            serde_json::from_str(&json).expect("deserialization failed");
        assert!(deserialized.enabled);
        assert_eq!(
            deserialized.endpoint,
            Some("https://telemetry.example.com".to_string())
        );
    }

    #[test]
    fn test_config_skip_serializing_none_endpoint() {
        let config = TelemetryConfig {
            enabled: true,
            endpoint: None,
        };
        let json = serde_json::to_string(&config).expect("serialization failed");
        // When endpoint is None, serde should skip it (due to skip_serializing_if)
        // So the JSON should NOT contain "endpoint": null
        assert!(!json.contains("endpoint"));
    }
}

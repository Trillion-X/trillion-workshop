// crates/entitlement/src/schema.rs

/// JSON Schema for Manifest.
///
/// Defines the structure and validation rules for manifest.json files.
/// This is the canonical schema all manifests must conform to.
pub const MANIFEST_SCHEMA: &str = r#"{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Entitlement Manifest",
  "description": "Manifest file for an entitlement bundle (manifest.json)",
  "type": "object",
  "required": ["schema_version", "artifact", "customer", "license", "publisher"],
  "properties": {
    "schema_version": {
      "type": "string",
      "pattern": "^\\d+\\.\\d+\\.\\d+$",
      "description": "Semantic version of the manifest schema"
    },
    "artifact": {
      "type": "object",
      "required": ["name", "version", "hash_algorithm", "hash", "payload_codec", "size_bytes"],
      "properties": {
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255,
          "description": "Artifact name (e.g., 'composition-engine')"
        },
        "version": {
          "type": "string",
          "pattern": "^\\d+\\.\\d+\\.\\d+$",
          "description": "Semantic version of the artifact"
        },
        "hash_algorithm": {
          "type": "string",
          "enum": ["multihash"],
          "description": "Hash algorithm used for integrity verification"
        },
        "hash": {
          "type": "string",
          "pattern": "^[0-9a-f]+:[0-9a-f]+$",
          "description": "Multihash code-hex identity of the artifact"
        },
        "payload_codec": {
          "type": "string",
          "enum": ["plaintext", "aes-gcm-256"],
          "description": "Codec used to encode the artifact payload"
        },
        "size_bytes": {
          "type": "integer",
          "minimum": 0,
          "description": "Size of the artifact file in bytes"
        },
        "targets": {
          "type": "object",
          "description": "Multi-target artifact set (schema_version 2.0.0+)",
          "additionalProperties": {
            "type": "object",
            "required": ["hash_algorithm", "hash", "payload_codec", "size_bytes"],
            "properties": {
              "hash_algorithm": {
                "type": "string",
                "enum": ["multihash"],
                "description": "Hash algorithm used for integrity verification"
              },
              "hash": {
                "type": "string",
                "pattern": "^[0-9a-f]+:[0-9a-f]+$",
                "description": "Multihash code-hex identity of the artifact"
              },
              "payload_codec": {
                "type": "string",
                "enum": ["plaintext", "aes-gcm-256"],
                "description": "Codec used to encode the artifact payload"
              },
              "size_bytes": {
                "type": "integer",
                "minimum": 0,
                "description": "Size of the artifact file in bytes"
              }
            },
            "additionalProperties": false
          }
        }
      },
      "additionalProperties": false
    },
    "customer": {
      "type": "object",
      "required": ["id", "organization", "watermark_id"],
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1,
          "description": "Customer identifier"
        },
        "organization": {
          "type": "string",
          "minLength": 1,
          "description": "Customer organization name"
        },
        "watermark_id": {
          "type": "string",
          "minLength": 1,
          "description": "Unique watermark identifier for this customer"
        }
      },
      "additionalProperties": false
    },
    "license": {
      "type": "object",
      "required": ["grant_id", "resource_id", "issued_at", "capabilities", "delivery_mode"],
      "properties": {
        "grant_id": {
          "type": "string",
          "minLength": 1,
          "description": "Signed grant identifier"
        },
        "resource_id": {
          "type": "string",
          "minLength": 1,
          "description": "Resource this grant permits"
        },
        "issued_at": {
          "type": "string",
          "format": "date-time",
          "description": "ISO 8601 timestamp when license was issued"
        },
        "expires_at": {
          "type": "string",
          "format": "date-time",
          "description": "ISO 8601 timestamp when grant expires"
        },
        "capabilities": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "List of granted capabilities"
        },
        "delivery_mode": {
          "type": "string",
          "enum": ["vault", "offline"],
          "description": "Delivery mode for the artifact"
        }
      },
      "additionalProperties": false
    },
    "publisher": {
      "type": "object",
      "required": ["public_key", "signed_at"],
      "properties": {
        "public_key": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$",
          "description": "Ed25519 public key (hex-encoded, 32 bytes = 64 chars)"
        },
        "signed_at": {
          "type": "string",
          "format": "date-time",
          "description": "ISO 8601 timestamp when manifest was signed"
        }
      },
      "additionalProperties": false
    }
  },
  "additionalProperties": false
}"#;

/// JSON Schema for Lockfile.
///
/// Defines the structure and validation rules for architect.lock.json files.
/// Lockfiles record when and how a manifest was delivered to a customer.
pub const LOCKFILE_SCHEMA: &str = r#"{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Entitlement Lockfile",
  "description": "Lockfile recording manifest delivery (architect.lock.json)",
  "type": "object",
  "required": ["schema_version", "customer_id", "artifact", "delivery", "manifest_hash", "locked_at"],
  "properties": {
    "schema_version": {
      "type": "string",
      "pattern": "^\\d+\\.\\d+\\.\\d+$",
      "description": "Semantic version of the lockfile schema"
    },
    "customer_id": {
      "type": "string",
      "minLength": 1,
      "description": "Customer identifier from manifest"
    },
    "artifact": {
      "type": "object",
      "required": ["name", "version", "hash_algorithm", "hash", "payload_codec", "size_bytes"],
      "properties": {
        "name": {
          "type": "string",
          "minLength": 1
        },
        "version": {
          "type": "string",
          "pattern": "^\\d+\\.\\d+\\.\\d+$"
        },
        "hash_algorithm": {
          "type": "string",
          "enum": ["multihash"]
        },
        "hash": {
          "type": "string",
          "pattern": "^[0-9a-f]+:[0-9a-f]+$"
        },
        "payload_codec": {
          "type": "string",
          "enum": ["plaintext", "aes-gcm-256"]
        },
        "size_bytes": {
          "type": "integer",
          "minimum": 0
        }
      },
      "additionalProperties": false
    },
    "delivery": {
      "type": "object",
      "required": ["mode", "delivered_at", "receipt_id"],
      "properties": {
        "mode": {
          "type": "string",
          "enum": ["vault", "offline"],
          "description": "Delivery mode used"
        },
        "delivered_at": {
          "type": "string",
          "format": "date-time",
          "description": "ISO 8601 timestamp of delivery"
        },
        "receipt_id": {
          "type": "string",
          "minLength": 1,
          "description": "Associated download receipt ID"
        }
      },
      "additionalProperties": false
    },
    "manifest_hash": {
      "type": "string",
      "pattern": "^[0-9a-f]+:[0-9a-f]+$",
      "description": "Multihash code-hex identity of the manifest.json file"
    },
    "locked_at": {
      "type": "string",
      "format": "date-time",
      "description": "ISO 8601 timestamp when lockfile was created"
    }
  },
  "additionalProperties": false
}"#;

/// JSON Schema for Download Receipt.
///
/// Defines the structure and validation rules for download receipts.
/// Receipts prove that a customer downloaded an artifact at a specific time.
pub const RECEIPT_SCHEMA: &str = r#"{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Download Receipt",
  "description": "Receipt proving artifact download (signed with ed25519)",
  "type": "object",
  "required": ["receipt_id", "customer_id", "artifact_hash", "artifact_version", "downloaded_at", "ip_address", "user_agent", "receipt_sig"],
  "properties": {
    "receipt_id": {
      "type": "string",
      "minLength": 1,
      "description": "Unique receipt identifier"
    },
    "customer_id": {
      "type": "string",
      "minLength": 1,
      "description": "Customer who downloaded"
    },
    "artifact_hash": {
      "type": "string",
      "pattern": "^[0-9a-f]+:[0-9a-f]+$",
      "description": "Multihash code-hex identity of artifact downloaded"
    },
    "artifact_version": {
      "type": "string",
      "pattern": "^\\d+\\.\\d+\\.\\d+$",
      "description": "Version of artifact downloaded"
    },
    "downloaded_at": {
      "type": "string",
      "format": "date-time",
      "description": "ISO 8601 timestamp of download"
    },
    "ip_address": {
      "type": "string",
      "description": "IP address of downloader (IPv4 or IPv6)"
    },
    "user_agent": {
      "type": "string",
      "description": "User agent string of downloader"
    },
    "receipt_sig": {
      "type": "string",
      "pattern": "^[a-f0-9]{128}$",
      "description": "Ed25519 signature over receipt contents (hex, 64 bytes = 128 chars)"
    }
  },
  "additionalProperties": false
}"#;

/// JSON Schema for Entitlements Registry.
///
/// Defines the structure and validation rules for entitlements.json files.
/// The entitlements registry is the vendor-signed catalog of all active customer licenses.
pub const ENTITLEMENTS_SCHEMA: &str = r#"{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Entitlements Registry",
  "description": "Vendor-signed catalog of customer entitlements (entitlements.json)",
  "type": "object",
  "required": ["schema_version", "issuer_key_id", "signed_at", "revoked_manifest_hashes", "entries"],
  "properties": {
    "schema_version": {
      "type": "string",
      "pattern": "^\\d+\\.\\d+\\.\\d+$",
      "description": "Semantic version of the entitlements schema"
    },
    "issuer_key_id": {
      "type": "string",
      "minLength": 1,
      "description": "Key identifier for the signing key used"
    },
    "signed_at": {
      "type": "string",
      "format": "date-time",
      "description": "ISO 8601 timestamp when registry was signed"
    },
    "revoked_manifest_hashes": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["alg", "hex"],
        "properties": {
          "alg": {
            "type": "string",
            "enum": ["multihash"],
            "description": "Hash algorithm"
          },
          "hex": {
            "type": "string",
            "pattern": "^[0-9a-f]+:[0-9a-f]+$",
            "description": "Multihash code-hex identity of revoked manifest"
          }
        },
        "additionalProperties": false
      },
      "description": "List of revoked manifest hashes"
    },
    "entries": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["customer_id", "license_key_hash", "grant_id", "resource_id", "policy_hash", "revocation_epoch", "capabilities", "allowed_origins", "allowed_bundle_ids", "expires_at", "status", "max_devices", "lease_duration_days"],
        "properties": {
          "customer_id": {
            "type": "string",
            "minLength": 1,
            "description": "Customer identifier"
          },
          "license_key_hash": {
            "type": "object",
            "required": ["alg", "hex"],
            "properties": {
              "alg": {
                "type": "string",
                "enum": ["multihash"],
                "description": "Hash algorithm"
              },
              "hex": {
                "type": "string",
                "pattern": "^[0-9a-f]+:[0-9a-f]+$",
                "description": "Multihash code-hex identity of license key"
              }
            },
            "additionalProperties": false
          },
          "grant_id": {
            "type": "string",
            "minLength": 1,
            "description": "Signed grant identifier"
          },
          "resource_id": {
            "type": "string",
            "minLength": 1,
            "description": "Resource this entitlement grants"
          },
          "policy_hash": {
            "type": "string",
            "pattern": "^[0-9a-f]+:[0-9a-f]+$",
            "description": "Policy hash that produced this entitlement"
          },
          "revocation_epoch": {
            "type": "integer",
            "minimum": 0,
            "description": "Current revocation epoch"
          },
          "capabilities": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "minItems": 1,
            "description": "List of granted capabilities"
          },
          "allowed_origins": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "minItems": 1,
            "description": "Allowed HTTP/HTTPS origins"
          },
          "allowed_bundle_ids": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "minItems": 1,
            "description": "Allowed application bundle IDs"
          },
          "expires_at": {
            "type": "string",
            "format": "date-time",
            "description": "ISO 8601 timestamp when license expires"
          },
          "status": {
            "type": "string",
            "enum": ["active", "suspended", "revoked"],
            "description": "Current status of the license"
          },
          "max_devices": {
            "type": "integer",
            "minimum": 1,
            "description": "Maximum number of devices for this license"
          },
          "lease_duration_days": {
            "type": "integer",
            "minimum": 1,
            "description": "Duration of lease in days"
          }
        },
        "additionalProperties": false
      },
      "description": "List of customer entitlements"
    }
  },
  "additionalProperties": false
}"#;

/// JSON Schema for Runtime Lease.
///
/// Defines the structure and validation rules for lease.json files.
/// Leases are time-bounded runtime permission grants bound to exact manifests.
pub const LEASE_SCHEMA: &str = r#"{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Runtime Lease",
  "description": "Cryptographic runtime lease — time-bounded permission grant",
  "type": "object",
  "required": ["schema", "license_account_id", "activation_id", "device_public_key_hash", "manifest_hash", "policy_hash", "revocation_epoch", "grant_id", "resource_id", "capabilities", "allowed_origins", "allowed_environments", "allowed_bundle_ids", "issued_at", "issuer_key_id"],
  "properties": {
    "schema": { "type": "string", "minLength": 1 },
    "license_account_id": { "type": "string", "minLength": 1 },
    "activation_id": { "type": "string", "minLength": 1 },
    "device_public_key_hash": { "type": "string", "pattern": "^[0-9a-f]+:[0-9a-f]+$" },
    "manifest_hash": { "type": "string", "pattern": "^[0-9a-f]+:[0-9a-f]+$" },
    "policy_hash": { "type": "string", "pattern": "^[0-9a-f]+:[0-9a-f]+$" },
    "revocation_epoch": { "type": "integer", "minimum": 0 },
    "grant_id": { "type": "string", "minLength": 1 },
    "resource_id": { "type": "string", "minLength": 1 },
    "capabilities": { "type": "array", "items": { "type": "string" } },
    "allowed_origins": { "type": "array", "items": { "type": "string" } },
    "allowed_environments": { "type": "array", "items": { "type": "string", "enum": ["web", "desktop", "ios", "android", "edge", "node", "ci"] } },
    "allowed_bundle_ids": { "type": "array", "items": { "type": "string" } },
    "lease_constraints": { "type": "array", "items": { "type": "object" } },
    "issued_at": { "type": "string", "format": "date-time" },
    "expires_at": { "type": ["string", "null"], "format": "date-time" },
    "issuer_key_id": { "type": "string", "minLength": 1 }
  },
  "additionalProperties": false
}"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_manifest_schema_is_valid_json() {
        let _: serde_json::Value =
            serde_json::from_str(MANIFEST_SCHEMA).expect("Manifest schema must be valid JSON");
    }

    #[test]
    fn test_lockfile_schema_is_valid_json() {
        let _: serde_json::Value =
            serde_json::from_str(LOCKFILE_SCHEMA).expect("Lockfile schema must be valid JSON");
    }

    #[test]
    fn test_receipt_schema_is_valid_json() {
        let _: serde_json::Value =
            serde_json::from_str(RECEIPT_SCHEMA).expect("Receipt schema must be valid JSON");
    }

    #[test]
    fn test_manifest_schema_has_required_properties() {
        let schema: serde_json::Value = serde_json::from_str(MANIFEST_SCHEMA).unwrap();
        let required = schema["required"].as_array().unwrap();
        assert!(required.iter().any(|v| v.as_str() == Some("artifact")));
        assert!(required.iter().any(|v| v.as_str() == Some("license")));
        assert!(required.iter().any(|v| v.as_str() == Some("publisher")));
    }

    #[test]
    fn test_lockfile_schema_has_required_properties() {
        let schema: serde_json::Value = serde_json::from_str(LOCKFILE_SCHEMA).unwrap();
        let required = schema["required"].as_array().unwrap();
        assert!(required.iter().any(|v| v.as_str() == Some("artifact")));
        assert!(required.iter().any(|v| v.as_str() == Some("delivery")));
    }

    #[test]
    fn test_receipt_schema_has_signature_field() {
        let schema: serde_json::Value = serde_json::from_str(RECEIPT_SCHEMA).unwrap();
        let props = schema["properties"].as_object().unwrap();
        assert!(props.contains_key("receipt_sig"));
    }

    #[test]
    fn test_entitlements_schema_is_valid_json() {
        let _: serde_json::Value = serde_json::from_str(ENTITLEMENTS_SCHEMA)
            .expect("Entitlements schema must be valid JSON");
    }

    #[test]
    fn test_entitlements_schema_has_required_properties() {
        let schema: serde_json::Value = serde_json::from_str(ENTITLEMENTS_SCHEMA).unwrap();
        let required = schema["required"].as_array().unwrap();
        assert!(required
            .iter()
            .any(|v| v.as_str() == Some("schema_version")));
        assert!(required.iter().any(|v| v.as_str() == Some("issuer_key_id")));
        assert!(required.iter().any(|v| v.as_str() == Some("entries")));
    }

    #[test]
    fn test_lease_schema_is_valid_json() {
        let _: serde_json::Value =
            serde_json::from_str(LEASE_SCHEMA).expect("Lease schema must be valid JSON");
    }

    #[test]
    fn test_lease_schema_has_required_properties() {
        let schema: serde_json::Value = serde_json::from_str(LEASE_SCHEMA).unwrap();
        let required = schema["required"].as_array().unwrap();
        assert!(required.iter().any(|v| v.as_str() == Some("schema")));
        assert!(required
            .iter()
            .any(|v| v.as_str() == Some("license_account_id")));
        assert!(required.iter().any(|v| v.as_str() == Some("activation_id")));
        assert!(required
            .iter()
            .any(|v| v.as_str() == Some("device_public_key_hash")));
        assert!(required.iter().any(|v| v.as_str() == Some("manifest_hash")));
        assert!(required.iter().any(|v| v.as_str() == Some("policy_hash")));
        assert!(required
            .iter()
            .any(|v| v.as_str() == Some("revocation_epoch")));
        assert!(required.iter().any(|v| v.as_str() == Some("issued_at")));
    }
}

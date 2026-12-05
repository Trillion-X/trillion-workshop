// crates/entitlement/src/canonical.rs
//
// RFC 8785 JSON Canonicalization Scheme (JCS)
//
// Transforms JSON into canonical form for cryptographic operations.
// Ensures deterministic byte representation regardless of input formatting.
//
// Key properties:
// - Object keys sorted lexicographically (Unicode code point order)
// - No whitespace (compact representation)
// - Numbers in shortest form (no trailing zeros)
// - Strings use minimal escaping
// - Arrays preserve order (JCS does not sort arrays)
// - No BOM, no trailing newline

use crate::error::{EntitlementError, Result};
use serde_json::Value;
use std::collections::BTreeMap;

pub struct Canonical;

impl Canonical {
    /// Canonicalize JSON bytes per RFC 8785 (JCS).
    ///
    /// # Arguments
    /// * `json_bytes` - Raw JSON input (can be pretty-printed, compact, with or without whitespace)
    ///
    /// # Returns
    /// Canonical JSON bytes suitable for signing (sorted keys, no whitespace)
    ///
    /// # Errors
    /// Returns error if input is not valid JSON
    pub fn canonicalize(json_bytes: &[u8]) -> Result<Vec<u8>> {
        // Parse input JSON
        let value: Value = serde_json::from_slice(json_bytes)
            .map_err(|e| EntitlementError::invalid_format(format!("Invalid JSON: {}", e)))?;

        // Canonicalize the parsed value
        let canonical_value = Self::canonicalize_value(&value);

        // Serialize with compact representation (no whitespace)
        serde_json::to_vec(&canonical_value).map_err(|e| {
            EntitlementError::invalid_format(format!("Canonicalization failed: {}", e))
        })
    }

    /// Recursively canonicalize a serde_json::Value.
    ///
    /// This function:
    /// - Sorts object keys lexicographically (Unicode code point order)
    /// - Recursively canonicalizes nested objects and arrays
    /// - Preserves array element order (does not sort arrays)
    /// - Leaves primitives unchanged
    ///
    /// # Arguments
    /// * `value` - The JSON value to canonicalize
    ///
    /// # Returns
    /// A canonicalized copy of the value with sorted keys at all nesting levels
    pub fn canonicalize_value(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                // Build a new object with keys sorted lexicographically
                let mut sorted_map = BTreeMap::new();

                for (key, val) in map.iter() {
                    // Recursively canonicalize the value
                    let canonical_val = Self::canonicalize_value(val);
                    sorted_map.insert(key.clone(), canonical_val);
                }

                // Convert sorted BTreeMap back to JSON object
                // BTreeMap maintains lexicographic order; serde_json::to_value preserves it
                Value::Object(
                    sorted_map
                        .into_iter()
                        .collect::<serde_json::Map<String, Value>>(),
                )
            }
            Value::Array(arr) => {
                // Recursively canonicalize array elements, preserving order
                let canonical_arr = arr.iter().map(Self::canonicalize_value).collect();
                Value::Array(canonical_arr)
            }
            Value::Number(n) => {
                // Normalize numbers: parse as f64 and re-serialize to remove trailing zeros
                // RFC 8785 specifies numbers in shortest form
                if let Some(i) = n.as_i64() {
                    // Integer: use compact form
                    Value::Number(i.into())
                } else if let Some(u) = n.as_u64() {
                    // Unsigned integer: use compact form
                    Value::Number(u.into())
                } else if let Some(f) = n.as_f64() {
                    // Float: normalize by re-parsing
                    // serde_json::Number preserves the shortest representation
                    if f.fract() == 0.0 && f.is_finite() {
                        // If the float is a whole number, represent it as integer
                        Value::Number((f as i64).into())
                    } else {
                        // For non-integer floats, use the number as-is
                        Value::Number(serde_json::Number::from_f64(f).unwrap_or_else(|| n.clone()))
                    }
                } else {
                    // Fallback: keep the number as-is
                    Value::Number(n.clone())
                }
            }
            // Primitives (null, bool, string) are left unchanged
            other => other.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_key_ordering() {
        // Keys should be sorted lexicographically
        let json = r#"{"b":1,"a":2}"#;
        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let canonical_str = String::from_utf8(canonical).unwrap();

        // Expected: {"a":2,"b":1} — keys in lexicographic order
        assert_eq!(canonical_str, r#"{"a":2,"b":1}"#);
    }

    #[test]
    fn test_nested_objects() {
        // Keys sorted at every nesting level
        let json = r#"{"z":{"b":1,"a":2},"a":{"z":3,"a":4}}"#;
        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let canonical_str = String::from_utf8(canonical).unwrap();

        // Both outer and inner keys sorted
        assert_eq!(canonical_str, r#"{"a":{"a":4,"z":3},"z":{"a":2,"b":1}}"#);
    }

    #[test]
    fn test_arrays_preserved() {
        // Array element order should NOT be changed
        let json = r#"[3,1,2]"#;
        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let canonical_str = String::from_utf8(canonical).unwrap();

        // Array order preserved
        assert_eq!(canonical_str, r#"[3,1,2]"#);
    }

    #[test]
    fn test_numbers_normalized() {
        // Numbers normalized to shortest form per RFC 8785
        let json = r#"{"a":1.0,"b":1.00,"c":1.5}"#;
        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let canonical_str = String::from_utf8(canonical).unwrap();

        // Whole number floats (1.0, 1.00) become integers (1)
        // Non-integer floats (1.5) are preserved as floats
        assert_eq!(canonical_str, r#"{"a":1,"b":1,"c":1.5}"#);
    }

    #[test]
    fn test_whitespace_removed() {
        // Pretty-printed JSON should produce same canonical output as compact JSON
        let pretty = r#"{
  "a": 1,
  "b": 2
}"#;
        let compact = r#"{"a":1,"b":2}"#;

        let canonical_pretty = Canonical::canonicalize(pretty.as_bytes()).unwrap();
        let canonical_compact = Canonical::canonicalize(compact.as_bytes()).unwrap();

        assert_eq!(canonical_pretty, canonical_compact);
    }

    #[test]
    fn test_deterministic() {
        // Same input always produces same output
        let json = r#"{"z":1,"a":2,"m":3}"#;

        let result1 = Canonical::canonicalize(json.as_bytes()).unwrap();
        let result2 = Canonical::canonicalize(json.as_bytes()).unwrap();

        assert_eq!(result1, result2);
    }

    #[test]
    fn test_invalid_json() {
        let invalid = r#"{"incomplete": "#;
        let result = Canonical::canonicalize(invalid.as_bytes());

        assert!(result.is_err());
    }

    #[test]
    fn test_complex_structure() {
        let json = r#"{
  "entries": [
    {"id": "b", "value": 2},
    {"id": "a", "value": 1}
  ],
  "metadata": {
    "version": "1.0.0",
    "created": "2026-02-23T00:00:00Z"
  }
}"#;

        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let canonical_str = String::from_utf8(canonical).unwrap();

        // Outer object keys sorted: entries, metadata
        // Arrays preserve order (both entries kept as-is)
        // Inner objects sorted: id before value in entries, created before version in metadata
        let value: Value = serde_json::from_str(&canonical_str).unwrap();

        // Verify structure: outer keys sorted
        let keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(|s| s.as_str())
            .collect();
        assert_eq!(keys, vec!["entries", "metadata"]);

        // Verify inner object keys sorted
        let metadata = &value["metadata"];
        let meta_keys: Vec<&str> = metadata
            .as_object()
            .unwrap()
            .keys()
            .map(|s| s.as_str())
            .collect();
        assert_eq!(meta_keys, vec!["created", "version"]);
    }

    #[test]
    fn test_empty_objects_and_arrays() {
        let json = r#"{"a":{},"b":[]}"#;
        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let canonical_str = String::from_utf8(canonical).unwrap();

        assert_eq!(canonical_str, r#"{"a":{},"b":[]}"#);
    }

    #[test]
    fn test_unicode_keys() {
        // Unicode characters in keys should be sorted by code point
        let json = r#"{"ö":"1","a":"2"}"#;
        let canonical = Canonical::canonicalize(json.as_bytes()).unwrap();
        let value: Value = serde_json::from_slice(&canonical).unwrap();

        // Verify it's valid JSON with sorted keys
        let keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(|s| s.as_str())
            .collect();
        // "a" should come before "ö" in Unicode code point order
        assert_eq!(keys, vec!["a", "ö"]);
    }
}

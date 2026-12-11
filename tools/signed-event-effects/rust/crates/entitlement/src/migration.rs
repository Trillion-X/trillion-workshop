// crates/entitlement/src/migration.rs
//
// Schema Migration Module
//
// Defines versioned schema migrations for the entitlement crate.
// Provides schema version detection and migration path planning.
//
// Key concepts:
// - SchemaVersion: semantic versioning (major.minor.patch)
// - MigrationRegistry: SSOT for all schema evolution steps
// - SchemaCheck: result of schema version comparison
// - check_schema(): detect version mismatches at boot

use serde::{Deserialize, Serialize};

/// Semantic version for entitlement schema.
///
/// Used to track which schema version a local database/store is at
/// and what version the current code expects.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SchemaVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl SchemaVersion {
    pub fn new(major: u32, minor: u32, patch: u32) -> Self {
        Self {
            major,
            minor,
            patch,
        }
    }

    /// Parse from string "M.m.p"
    pub fn parse(s: &str) -> Option<Self> {
        let parts: Vec<&str> = s.split('.').collect();
        if parts.len() != 3 {
            return None;
        }
        Some(Self {
            major: parts[0].parse().ok()?,
            minor: parts[1].parse().ok()?,
            patch: parts[2].parse().ok()?,
        })
    }

    /// Format as string "M.m.p"
    pub fn to_string_version(&self) -> String {
        format!("{}.{}.{}", self.major, self.minor, self.patch)
    }

    /// The current schema version expected by this code.
    ///
    /// CRITICAL: This is auto-derived from `MigrationRegistry::canonical().target_version()`.
    /// Do NOT manually update this constant — it will diverge from the registry.
    /// When you add a migration to `MigrationRegistry::canonical()`, `current()` automatically reflects it.
    pub fn current() -> Self {
        // Derived from registry to prevent dual-update brittleness (L030).
        // If you're tempted to hardcode a version here, you've missed a migration.
        MigrationRegistry::canonical().target_version()
    }
}

impl std::fmt::Display for SchemaVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// A single migration step.
///
/// Migrations are SQL strings that transform the schema from one version to another.
/// They are applied in order from `from_version` to `to_version`.
#[derive(Debug, Clone, PartialEq)]
pub struct MigrationStep {
    /// Version this migration starts from
    pub from_version: SchemaVersion,
    /// Version this migration produces
    pub to_version: SchemaVersion,
    /// SQL to execute for this migration
    pub sql: &'static str,
    /// Human-readable description
    pub description: &'static str,
}

/// Registry of all entitlement schema migrations.
///
/// The registry is the SSOT for schema evolution.
/// `detect_and_migrate()` walks the registry from current to target.
pub struct MigrationRegistry {
    steps: Vec<MigrationStep>,
}

impl MigrationRegistry {
    /// Create a new empty registry.
    pub fn new() -> Self {
        Self { steps: Vec::new() }
    }

    /// Create the canonical entitlement migration registry.
    ///
    /// Contains all known migration steps in order.
    pub fn canonical() -> Self {
        // No migrations yet — v1.0.0 is the initial version.
        // Migrations will be added here as schema versions bump.
        Self::new()
    }

    /// Add a migration step.
    pub fn add(&mut self, step: MigrationStep) {
        self.steps.push(step);
    }

    /// Get the migration path from `current` to `target`.
    ///
    /// Returns an ordered list of MigrationSteps to apply, or None if no path exists.
    pub fn path(
        &self,
        current: &SchemaVersion,
        target: &SchemaVersion,
    ) -> Option<Vec<&MigrationStep>> {
        if current == target {
            return Some(vec![]); // Already at target
        }
        if current > target {
            return None; // Downgrade not supported
        }

        let mut path = Vec::new();
        let mut version = current.clone();

        loop {
            if version == *target {
                return Some(path);
            }

            // Find the next step from current version
            let next = self.steps.iter().find(|s| s.from_version == version);
            match next {
                Some(step) => {
                    version = step.to_version.clone();
                    path.push(step);
                }
                None => return None, // No path found
            }
        }
    }

    /// Get the target version (the version after all migrations).
    pub fn target_version(&self) -> SchemaVersion {
        self.steps
            .last()
            .map(|s| s.to_version.clone())
            .unwrap_or_else(|| SchemaVersion::new(1, 0, 0))
    }
}

impl Default for MigrationRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// Schema mismatch detection result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SchemaCheck {
    /// Schema is up to date
    UpToDate,
    /// Schema needs migration
    NeedsMigration {
        current: String,
        target: String,
        steps: usize,
    },
    /// Schema is newer than code (code needs update)
    CodeOutdated {
        current: String,
        code_version: String,
    },
    /// No schema version found (fresh install)
    Fresh,
}

/// Check schema version and determine what action is needed.
///
/// This function does NOT run migrations — it only checks.
/// The caller decides whether to proceed with migration.
pub fn check_schema(current_version: Option<&str>, registry: &MigrationRegistry) -> SchemaCheck {
    let target = registry.target_version();

    match current_version {
        None => SchemaCheck::Fresh,
        Some(version_str) => match SchemaVersion::parse(version_str) {
            None => SchemaCheck::Fresh, // Unparseable = treat as fresh
            Some(current) => {
                if current == target {
                    SchemaCheck::UpToDate
                } else if current < target {
                    let steps = registry
                        .path(&current, &target)
                        .map(|p| p.len())
                        .unwrap_or(0);
                    SchemaCheck::NeedsMigration {
                        current: current.to_string_version(),
                        target: target.to_string_version(),
                        steps,
                    }
                } else {
                    SchemaCheck::CodeOutdated {
                        current: current.to_string_version(),
                        code_version: target.to_string_version(),
                    }
                }
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_schema_version_parse() {
        let v = SchemaVersion::parse("1.0.0").unwrap();
        assert_eq!(v.major, 1);
        assert_eq!(v.minor, 0);
        assert_eq!(v.patch, 0);
    }

    #[test]
    fn test_schema_version_parse_invalid() {
        assert_eq!(SchemaVersion::parse("abc"), None);
        assert_eq!(SchemaVersion::parse("1.0"), None);
        assert_eq!(SchemaVersion::parse(""), None);
        assert_eq!(SchemaVersion::parse("1.0.0.0"), None);
    }

    #[test]
    fn test_schema_version_ordering() {
        let v1_0_0 = SchemaVersion::new(1, 0, 0);
        let v1_1_0 = SchemaVersion::new(1, 1, 0);
        let v2_0_0 = SchemaVersion::new(2, 0, 0);

        assert!(v1_0_0 < v1_1_0);
        assert!(v1_1_0 < v2_0_0);
        assert!(v1_0_0 < v2_0_0);
        assert!(v2_0_0 > v1_1_0);
    }

    #[test]
    fn test_schema_version_display() {
        let v = SchemaVersion::new(1, 2, 3);
        assert_eq!(v.to_string(), "1.2.3");
        assert_eq!(v.to_string_version(), "1.2.3");
    }

    #[test]
    fn test_schema_version_equality() {
        let v1 = SchemaVersion::new(1, 0, 0);
        let v2 = SchemaVersion::new(1, 0, 0);
        let v3 = SchemaVersion::new(1, 0, 1);

        assert_eq!(v1, v2);
        assert_ne!(v1, v3);
    }

    #[test]
    fn test_registry_canonical_empty() {
        let registry = MigrationRegistry::canonical();
        assert_eq!(registry.steps.len(), 0);
    }

    #[test]
    fn test_registry_target_version() {
        let registry = MigrationRegistry::canonical();
        // When no steps, target_version() returns default (1.0.0)
        let target = registry.target_version();
        assert_eq!(target, SchemaVersion::new(1, 0, 0));
    }

    #[test]
    fn test_registry_path_same_version() {
        let registry = MigrationRegistry::canonical();
        let v = SchemaVersion::new(1, 0, 0);
        let path = registry.path(&v, &v).unwrap();
        assert!(path.is_empty());
    }

    #[test]
    fn test_registry_path_with_steps() {
        let mut registry = MigrationRegistry::new();
        let step = MigrationStep {
            from_version: SchemaVersion::new(1, 0, 0),
            to_version: SchemaVersion::new(1, 1, 0),
            sql: "ALTER TABLE foo ADD COLUMN bar TEXT;",
            description: "Add bar column",
        };
        registry.add(step);

        let from = SchemaVersion::new(1, 0, 0);
        let to = SchemaVersion::new(1, 1, 0);
        let path = registry.path(&from, &to).unwrap();
        assert_eq!(path.len(), 1);
        assert_eq!(path[0].description, "Add bar column");
    }

    #[test]
    fn test_registry_path_no_route() {
        let registry = MigrationRegistry::canonical();
        let from = SchemaVersion::new(1, 0, 0);
        let to = SchemaVersion::new(2, 0, 0);
        let path = registry.path(&from, &to);
        assert!(path.is_none());
    }

    #[test]
    fn test_registry_path_downgrade() {
        let registry = MigrationRegistry::canonical();
        let from = SchemaVersion::new(2, 0, 0);
        let to = SchemaVersion::new(1, 0, 0);
        let path = registry.path(&from, &to);
        assert!(path.is_none()); // Downgrade not supported
    }

    #[test]
    fn test_check_schema_fresh() {
        let registry = MigrationRegistry::canonical();
        let result = check_schema(None, &registry);
        assert!(matches!(result, SchemaCheck::Fresh));
    }

    #[test]
    fn test_check_schema_up_to_date() {
        let registry = MigrationRegistry::canonical();
        // canonical() has no steps, so target is 1.0.0
        let result = check_schema(Some("1.0.0"), &registry);
        assert!(matches!(result, SchemaCheck::UpToDate));
    }

    #[test]
    fn test_check_schema_needs_migration() {
        let mut registry = MigrationRegistry::new();
        let step = MigrationStep {
            from_version: SchemaVersion::new(1, 0, 0),
            to_version: SchemaVersion::new(1, 1, 0),
            sql: "ALTER TABLE foo ADD COLUMN bar TEXT;",
            description: "Add bar column",
        };
        registry.add(step);

        let result = check_schema(Some("1.0.0"), &registry);
        match result {
            SchemaCheck::NeedsMigration {
                current,
                target,
                steps,
            } => {
                assert_eq!(current, "1.0.0");
                assert_eq!(target, "1.1.0");
                assert_eq!(steps, 1);
            }
            _ => panic!("Expected NeedsMigration"),
        }
    }

    #[test]
    fn test_check_schema_code_outdated() {
        let registry = MigrationRegistry::canonical();
        // canonical() target is 1.0.0, but current is 2.0.0
        let result = check_schema(Some("2.0.0"), &registry);
        match result {
            SchemaCheck::CodeOutdated {
                current,
                code_version,
            } => {
                assert_eq!(current, "2.0.0");
                assert_eq!(code_version, "1.0.0");
            }
            _ => panic!("Expected CodeOutdated"),
        }
    }
}

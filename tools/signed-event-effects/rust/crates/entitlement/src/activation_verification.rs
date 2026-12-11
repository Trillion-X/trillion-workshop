use std::cmp::Ordering;

use bitfield_crypto::Multihash;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{ActivationLicenseState as LicenseState, GrantConstraint, Lease, Signing};

/// Verification result with derived seed and latest accepted activation time.
pub struct ActivationVerificationResult {
    pub state: LicenseState,
    pub session_seed: Option<Vec<u8>>,
    pub latest_accepted_activation_time: String,
}

/// All caller-observed local facts needed to verify a signed activation lease.
pub struct ActivationLeaseVerificationInput<'a> {
    pub lease: &'a Lease,
    pub lease_sig: &'a str,
    pub manifest_json: &'a str,
    pub manifest_sig: &'a str,
    pub public_key_hex: &'a str,
    pub nonce: &'a [u8],
    pub current_origin: &'a str,
    pub current_environment: &'a str,
    pub current_bundle_id: &'a str,
    pub device_public_key_hash: &'a str,
    pub persisted_latest_accepted_activation_time: &'a str,
    pub persisted_revocation_epoch: u64,
    pub current_time: DateTime<Utc>,
    pub clock_tolerance_secs: i64,
}

/// Generic resource request evaluated against signed lease constraints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResourceConstraintRequest {
    pub resource_id: String,
    #[serde(default)]
    pub feature_id: Option<String>,
    #[serde(default)]
    pub unit_id: Option<String>,
    #[serde(default)]
    pub requested_quantity: Option<Value>,
    #[serde(default)]
    pub requested_concurrency: Option<u64>,
    #[serde(default)]
    pub requested_budget: Option<BudgetRequest>,
}

/// Budget request in integer minor units, e.g. cents.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BudgetRequest {
    pub currency: String,
    pub minor_units: Value,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConstraintOutcome {
    Allowed,
    Denied,
    Throttled,
    QuotaExceeded,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResourceConstraintDecision {
    pub constraint_id: String,
    pub resource_id: String,
    pub constraint: String,
    pub allowed: bool,
    pub outcome: ConstraintOutcome,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResourceConstraintCheck {
    pub policy_hash: String,
    pub resource_id: String,
    pub allowed: bool,
    pub outcome: ConstraintOutcome,
    pub decisions: Vec<ResourceConstraintDecision>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "constraint", rename_all = "snake_case")]
enum SignedResourceConstraint {
    FeatureGate {
        feature_id: String,
        enabled: bool,
    },
    MaxRate {
        unit_id: String,
        max_quantity: Value,
    },
    MaxConcurrency {
        max: u64,
    },
    MaxBudget {
        amount: BudgetLimit,
    },
    RenewalInterval {
        days: u64,
    },
}

#[derive(Debug, Clone, Deserialize)]
struct BudgetLimit {
    currency: String,
    minor_units: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DecimalValue {
    mantissa: i128,
    scale: u32,
}

/// Full activation lease verification chain.
pub fn verify_activation_lease(
    input: ActivationLeaseVerificationInput<'_>,
) -> ActivationVerificationResult {
    if input.lease_sig.trim().is_empty() {
        return activation_error(LicenseState::LeaseSignatureMissing);
    }
    if input.manifest_json.trim().is_empty() {
        return activation_error(LicenseState::ManifestMissing);
    }
    if input.manifest_sig.trim().is_empty() {
        return activation_error(LicenseState::ManifestSignatureMissing);
    }
    if input.public_key_hex.trim().is_empty() {
        return activation_error(LicenseState::PublisherKeyMissing);
    }
    if input.device_public_key_hash.trim().is_empty() {
        return activation_error(LicenseState::DeviceKeyMissing);
    }

    let canonical = match input.lease.to_canonical_bytes() {
        Ok(bytes) => bytes,
        Err(_) => return activation_error(LicenseState::LeaseSignatureInvalid),
    };

    if Signing::verify(&canonical, input.lease_sig, input.public_key_hex).is_err() {
        return activation_error(LicenseState::LeaseSignatureInvalid);
    }

    if input.lease.validate().is_err() || !activation_hashes_are_canonical(input.lease) {
        return activation_error(LicenseState::LeaseInvalidFormat);
    }

    if validate_activation_lease_constraints(input.lease).is_err() {
        return activation_error(LicenseState::ResourceConstraintInvalid);
    }

    if Signing::verify(
        input.manifest_json.as_bytes(),
        input.manifest_sig,
        input.public_key_hex,
    )
    .is_err()
    {
        return activation_error(LicenseState::ManifestSignatureInvalid);
    }

    let actual_manifest_hash = Multihash::hash(input.manifest_json.as_bytes()).to_code_hex();
    if input.lease.manifest_hash != actual_manifest_hash {
        return activation_error(LicenseState::ManifestBindingMismatch);
    }

    if !is_canonical_hash(input.device_public_key_hash)
        || input.lease.device_public_key_hash != input.device_public_key_hash
    {
        return activation_error(LicenseState::DeviceBindingMismatch);
    }

    if input.lease.revocation_epoch < input.persisted_revocation_epoch {
        return activation_error(LicenseState::RevocationEpochStale);
    }

    if !input
        .lease
        .allowed_environments
        .iter()
        .any(|environment| environment == input.current_environment)
    {
        return activation_error(LicenseState::EnvironmentUnauthorized);
    }

    if input.current_environment == "web"
        && !input.current_origin.is_empty()
        && input.lease.verify_origin(input.current_origin).is_err()
    {
        return activation_error(LicenseState::OriginNotAllowed);
    }

    if input.current_bundle_id.is_empty()
        || !input
            .lease
            .allowed_bundle_ids
            .iter()
            .any(|bundle_id| bundle_id == input.current_bundle_id)
    {
        return activation_error(LicenseState::BundleUnauthorized);
    }

    let tolerance = match signed_duration(input.clock_tolerance_secs) {
        Some(tolerance) => tolerance,
        None => return activation_error(LicenseState::LeaseInvalidFormat),
    };

    let issued_at = match parse_time(&input.lease.issued_at) {
        Some(issued_at) => issued_at,
        None => return activation_error(LicenseState::LeaseInvalidFormat),
    };

    if let Some(expires_at_str) = &input.lease.expires_at {
        let expires_at = match parse_time(expires_at_str) {
            Some(expires_at) => expires_at,
            None => return activation_error(LicenseState::LeaseInvalidFormat),
        };
        if input.current_time > expires_at + tolerance {
            return activation_error(LicenseState::Expired);
        }
    }

    let latest_accepted_activation_time =
        if input.persisted_latest_accepted_activation_time.is_empty() {
            issued_at
        } else {
            match parse_time(input.persisted_latest_accepted_activation_time) {
                Some(persisted) => std::cmp::max(persisted, issued_at),
                None => return activation_error(LicenseState::ClockTamperingDetected),
            }
        };

    if input.current_time + tolerance < latest_accepted_activation_time {
        return activation_error(LicenseState::ClockTamperingDetected);
    }

    let new_latest_accepted_activation_time =
        std::cmp::max(input.current_time, latest_accepted_activation_time);

    let mut seed_input = Vec::new();
    seed_input.extend_from_slice(&canonical);
    seed_input.extend_from_slice(input.nonce);
    let seed_bytes = Multihash::hash(&seed_input).encode();

    ActivationVerificationResult {
        state: LicenseState::Valid,
        session_seed: Some(seed_bytes),
        latest_accepted_activation_time: new_latest_accepted_activation_time.to_rfc3339(),
    }
}

/// Validate and evaluate signed resource constraints for one local request.
pub fn evaluate_activation_resource_constraints(
    policy_hash: &str,
    constraints: &[GrantConstraint],
    request: &ResourceConstraintRequest,
) -> Result<ResourceConstraintCheck, LicenseState> {
    if request.resource_id.trim().is_empty() || !is_canonical_hash(policy_hash) {
        return Err(LicenseState::ResourceConstraintInvalid);
    }

    let mut decisions = Vec::new();
    for constraint in constraints
        .iter()
        .filter(|constraint| constraint.resource_id == request.resource_id)
    {
        let signed = parse_constraint(constraint, policy_hash)?;
        if let Some(decision) = decide_constraint(constraint, &signed, request)? {
            decisions.push(decision);
        }
    }

    let failed = decisions.iter().find(|decision| !decision.allowed);
    let outcome = failed
        .map(|decision| decision.outcome)
        .unwrap_or(ConstraintOutcome::Allowed);

    Ok(ResourceConstraintCheck {
        policy_hash: policy_hash.to_string(),
        resource_id: request.resource_id.clone(),
        allowed: failed.is_none(),
        outcome,
        decisions,
    })
}

/// Validate every signed resource constraint inside the activation lease.
pub fn validate_activation_lease_constraints(lease: &Lease) -> Result<(), LicenseState> {
    for constraint in &lease.lease_constraints {
        parse_constraint(constraint, &lease.policy_hash)?;
    }
    Ok(())
}

/// Verify caller-declared capabilities against required/optional sets.
pub fn verify_capabilities_json(
    required_json: &str,
    optional_json: &str,
    provided_json: &str,
) -> String {
    let required: Vec<String> = serde_json::from_str(required_json).unwrap_or_default();
    let optional: Vec<String> = serde_json::from_str(optional_json).unwrap_or_default();
    let provided: Vec<String> = serde_json::from_str(provided_json).unwrap_or_default();

    let provided_set: std::collections::HashSet<&str> =
        provided.iter().map(|value| value.as_str()).collect();

    let missing: Vec<&str> = required
        .iter()
        .filter(|capability| !provided_set.contains(capability.as_str()))
        .map(|value| value.as_str())
        .collect();

    let degraded: Vec<&str> = optional
        .iter()
        .filter(|capability| !provided_set.contains(capability.as_str()))
        .map(|value| value.as_str())
        .collect();

    serde_json::json!({
        "valid": missing.is_empty(),
        "missing": missing,
        "degraded": degraded,
    })
    .to_string()
}

fn decide_constraint(
    envelope: &GrantConstraint,
    signed: &SignedResourceConstraint,
    request: &ResourceConstraintRequest,
) -> Result<Option<ResourceConstraintDecision>, LicenseState> {
    let decision = match signed {
        SignedResourceConstraint::FeatureGate {
            feature_id,
            enabled,
        } => {
            if request.feature_id.as_deref() != Some(feature_id.as_str()) {
                return Ok(None);
            }
            Some(decision(
                envelope,
                "feature_gate",
                *enabled,
                if *enabled {
                    ConstraintOutcome::Allowed
                } else {
                    ConstraintOutcome::Denied
                },
            ))
        }
        SignedResourceConstraint::MaxRate {
            unit_id,
            max_quantity,
        } => {
            if request.unit_id.as_deref() != Some(unit_id.as_str()) {
                return Ok(None);
            }
            let requested = request
                .requested_quantity
                .as_ref()
                .and_then(decimal_from_value)
                .ok_or(LicenseState::ResourceConstraintInvalid)?;
            let max =
                decimal_from_value(max_quantity).ok_or(LicenseState::ResourceConstraintInvalid)?;
            let allowed = compare_decimal(requested, max)
                .map(|ordering| ordering != Ordering::Greater)
                .ok_or(LicenseState::ResourceConstraintInvalid)?;
            Some(decision(
                envelope,
                "max_rate",
                allowed,
                if allowed {
                    ConstraintOutcome::Allowed
                } else {
                    ConstraintOutcome::Throttled
                },
            ))
        }
        SignedResourceConstraint::MaxConcurrency { max } => {
            let requested = match request.requested_concurrency {
                Some(requested) => requested,
                None => return Ok(None),
            };
            Some(decision(
                envelope,
                "max_concurrency",
                requested <= *max,
                if requested <= *max {
                    ConstraintOutcome::Allowed
                } else {
                    ConstraintOutcome::QuotaExceeded
                },
            ))
        }
        SignedResourceConstraint::MaxBudget { amount } => {
            let requested = match &request.requested_budget {
                Some(requested) => requested,
                None => return Ok(None),
            };
            if requested.currency != amount.currency {
                return Err(LicenseState::ResourceConstraintInvalid);
            }
            let requested_units = minor_units_from_value(&requested.minor_units)
                .ok_or(LicenseState::ResourceConstraintInvalid)?;
            let max_units = minor_units_from_value(&amount.minor_units)
                .ok_or(LicenseState::ResourceConstraintInvalid)?;
            Some(decision(
                envelope,
                "max_budget",
                requested_units <= max_units,
                if requested_units <= max_units {
                    ConstraintOutcome::Allowed
                } else {
                    ConstraintOutcome::Throttled
                },
            ))
        }
        SignedResourceConstraint::RenewalInterval { days } => Some(decision(
            envelope,
            "renewal_interval",
            *days > 0,
            if *days > 0 {
                ConstraintOutcome::Allowed
            } else {
                ConstraintOutcome::Denied
            },
        )),
    };

    Ok(decision)
}

fn decision(
    constraint: &GrantConstraint,
    kind: &str,
    allowed: bool,
    outcome: ConstraintOutcome,
) -> ResourceConstraintDecision {
    ResourceConstraintDecision {
        constraint_id: constraint.constraint_id.clone(),
        resource_id: constraint.resource_id.clone(),
        constraint: kind.to_string(),
        allowed,
        outcome,
        reason: if allowed {
            "constraint allowed".to_string()
        } else {
            "constraint denied".to_string()
        },
    }
}

fn parse_constraint(
    constraint: &GrantConstraint,
    policy_hash: &str,
) -> Result<SignedResourceConstraint, LicenseState> {
    if constraint.constraint_id.trim().is_empty()
        || constraint.resource_id.trim().is_empty()
        || constraint.predicate != "resource_constraint"
    {
        return Err(LicenseState::ResourceConstraintInvalid);
    }

    if let Some(value_policy_hash) = constraint
        .value
        .get("policy_hash")
        .and_then(|value| value.as_str())
    {
        if value_policy_hash != policy_hash || !is_canonical_hash(value_policy_hash) {
            return Err(LicenseState::ResourceConstraintInvalid);
        }
    }

    serde_json::from_value(constraint.value.clone())
        .map_err(|_| LicenseState::ResourceConstraintInvalid)
}

fn activation_hashes_are_canonical(lease: &Lease) -> bool {
    is_canonical_hash(&lease.device_public_key_hash)
        && is_canonical_hash(&lease.manifest_hash)
        && is_canonical_hash(&lease.policy_hash)
}

fn is_canonical_hash(value: &str) -> bool {
    Multihash::from_code_hex(value).is_ok()
}

fn signed_duration(seconds: i64) -> Option<Duration> {
    if seconds < 0 {
        None
    } else {
        Some(Duration::seconds(seconds))
    }
}

fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|date_time| date_time.with_timezone(&Utc))
}

fn decimal_from_value(value: &Value) -> Option<DecimalValue> {
    if let Some(object_value) = value.get("value") {
        return decimal_from_value(object_value);
    }
    if let Some(text) = value.as_str() {
        return DecimalValue::parse(text);
    }
    if let Some(number) = value.as_i64() {
        return DecimalValue::parse(&number.to_string());
    }
    if let Some(number) = value.as_u64() {
        return DecimalValue::parse(&number.to_string());
    }
    value.as_f64().and_then(|number| {
        if number.is_finite() {
            DecimalValue::parse(&number.to_string())
        } else {
            None
        }
    })
}

fn minor_units_from_value(value: &Value) -> Option<i128> {
    if let Some(text) = value.as_str() {
        return text.parse::<i128>().ok();
    }
    if let Some(number) = value.as_i64() {
        return Some(number.into());
    }
    value.as_u64().map(Into::into)
}

fn compare_decimal(left: DecimalValue, right: DecimalValue) -> Option<Ordering> {
    let scale = left.scale.max(right.scale);
    let left_scaled = left
        .mantissa
        .checked_mul(pow10(scale.checked_sub(left.scale)?)?)?;
    let right_scaled = right
        .mantissa
        .checked_mul(pow10(scale.checked_sub(right.scale)?)?)?;
    Some(left_scaled.cmp(&right_scaled))
}

fn pow10(exponent: u32) -> Option<i128> {
    let mut value = 1_i128;
    for _ in 0..exponent {
        value = value.checked_mul(10)?;
    }
    Some(value)
}

impl DecimalValue {
    fn parse(value: &str) -> Option<Self> {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return None;
        }

        let (negative, unsigned) = match trimmed.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, trimmed),
        };
        if unsigned.is_empty() || unsigned == "." {
            return None;
        }

        let mut parts = unsigned.split('.');
        let whole = parts.next()?;
        let fraction = parts.next().unwrap_or("");
        if parts.next().is_some() {
            return None;
        }
        if (!whole.is_empty() && !whole.chars().all(|character| character.is_ascii_digit()))
            || (!fraction.is_empty()
                && !fraction.chars().all(|character| character.is_ascii_digit()))
        {
            return None;
        }

        let digits = format!("{}{}", whole, fraction);
        let mantissa = if digits.is_empty() {
            0
        } else {
            digits.parse::<i128>().ok()?
        };

        Some(Self {
            mantissa: if negative { -mantissa } else { mantissa },
            scale: fraction.len().try_into().ok()?,
        })
    }
}

fn activation_error(state: LicenseState) -> ActivationVerificationResult {
    ActivationVerificationResult {
        state,
        session_seed: None,
        latest_accepted_activation_time: String::new(),
    }
}

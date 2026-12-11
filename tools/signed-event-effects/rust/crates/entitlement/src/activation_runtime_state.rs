use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, Duration, Utc};

use crate::{
    evaluate_activation_resource_constraints, ActivationLicenseState as LicenseState,
    GrantConstraint, ResourceConstraintCheck, ResourceConstraintRequest,
};

struct ActivationRuntimeState {
    license_state: LicenseState,
    lease_expires_at: Option<String>,
    session_seed: Option<Vec<u8>>,
    latest_accepted_activation_time: String,
    clock_tolerance_secs: i64,
    policy_hash: String,
    lease_constraints: Vec<GrantConstraint>,
}

impl Default for ActivationRuntimeState {
    fn default() -> Self {
        Self {
            license_state: LicenseState::LeaseSignatureInvalid,
            lease_expires_at: None,
            session_seed: None,
            latest_accepted_activation_time: String::new(),
            clock_tolerance_secs: 0,
            policy_hash: String::new(),
            lease_constraints: Vec::new(),
        }
    }
}

static ACTIVATION_RUNTIME_STATE: OnceLock<Mutex<ActivationRuntimeState>> = OnceLock::new();

fn activation_runtime_state() -> &'static Mutex<ActivationRuntimeState> {
    ACTIVATION_RUNTIME_STATE.get_or_init(|| Mutex::new(ActivationRuntimeState::default()))
}

/// Update state after successful activation lease verification.
pub fn set_activation_booted(
    state: LicenseState,
    expires_at: Option<String>,
    seed: Vec<u8>,
    latest_accepted_activation_time: String,
    clock_tolerance_secs: i64,
    policy_hash: String,
    lease_constraints: Vec<GrantConstraint>,
) {
    if let Ok(mut engine_state) = activation_runtime_state().lock() {
        engine_state.license_state = state;
        engine_state.lease_expires_at = expires_at;
        engine_state.session_seed = Some(seed);
        engine_state.latest_accepted_activation_time = latest_accepted_activation_time;
        engine_state.clock_tolerance_secs = clock_tolerance_secs;
        engine_state.policy_hash = policy_hash;
        engine_state.lease_constraints = lease_constraints;
    }
}

/// Re-check lease expiry at an operation boundary.
pub fn check_activation_at_boundary(current_time: DateTime<Utc>) -> LicenseState {
    let Ok(engine_state) = activation_runtime_state().lock() else {
        return LicenseState::LeaseSignatureInvalid;
    };

    if engine_state.license_state != LicenseState::Valid {
        return engine_state.license_state;
    }

    let Some(expires_str) = &engine_state.lease_expires_at else {
        return engine_state.license_state;
    };

    let Ok(expires_dt) = DateTime::parse_from_rfc3339(expires_str) else {
        return LicenseState::LeaseInvalidFormat;
    };

    let tolerance = Duration::seconds(engine_state.clock_tolerance_secs);
    if current_time > expires_dt.with_timezone(&Utc) + tolerance {
        LicenseState::Expired
    } else {
        engine_state.license_state
    }
}

/// Evaluate one resource request against the signed constraints from verified boot.
pub fn evaluate_current_activation_resource_constraints(
    request_json: &str,
) -> Result<ResourceConstraintCheck, LicenseState> {
    let request: ResourceConstraintRequest =
        serde_json::from_str(request_json).map_err(|_| LicenseState::ResourceConstraintInvalid)?;

    let Ok(engine_state) = activation_runtime_state().lock() else {
        return Err(LicenseState::LeaseSignatureInvalid);
    };
    if engine_state.license_state != LicenseState::Valid {
        return Err(engine_state.license_state);
    }

    evaluate_activation_resource_constraints(
        &engine_state.policy_hash,
        &engine_state.lease_constraints,
        &request,
    )
}

/// Get current activation verifier state.
pub fn get_activation_state() -> LicenseState {
    if let Ok(engine_state) = activation_runtime_state().lock() {
        engine_state.license_state
    } else {
        LicenseState::LeaseSignatureInvalid
    }
}

/// Get the latest accepted activation time.
pub fn get_latest_accepted_activation_time() -> String {
    if let Ok(engine_state) = activation_runtime_state().lock() {
        engine_state.latest_accepted_activation_time.clone()
    } else {
        String::new()
    }
}

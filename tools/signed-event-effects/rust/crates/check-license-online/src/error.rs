/// check-license-online program error types with structured JSON responses.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CheckLicenseOnlineErrorCode {
    InvalidRequest,
    InvalidGrant,
    AccountNotAuthorized,
    AccessDenied,
    SignedEventEffectsStateUnavailable,
    ActivationHandoffUnavailable,
    PolicyDataInvalid,
    LicenseExpired,
    LicenseRevoked,
    ReleaseRevoked,
    RateLimited,
    DeviceLimitExceeded,
    InternalError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckLicenseOnlineError {
    pub code: CheckLicenseOnlineErrorCode,
    pub message: String,
    pub hint: Option<String>,
}

impl CheckLicenseOnlineError {
    pub fn invalid_request(reason: impl Into<String>) -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::InvalidRequest,
            message: reason.into(),
            hint: Some("Send the canonical check-license-online request shape.".to_string()),
        }
    }

    pub fn invalid_grant() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::InvalidGrant,
            message: "Activation handoff is invalid or unavailable.".to_string(),
            hint: None,
        }
    }

    pub fn activation_handoff_unavailable() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::ActivationHandoffUnavailable,
            message: "Activation handoff storage is unavailable.".to_string(),
            hint: Some("Retry activation later.".to_string()),
        }
    }

    pub fn account_not_authorized() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::AccountNotAuthorized,
            message: "Account or activation is not authorized.".to_string(),
            hint: Some("Activate this device or verify the account.".to_string()),
        }
    }

    pub fn access_denied(reason: impl Into<String>) -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::AccessDenied,
            message: reason.into(),
            hint: Some(
                "Check the signed account agreement and policy projection count.".to_string(),
            ),
        }
    }

    pub fn signed_event_effects_state_unavailable() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::SignedEventEffectsStateUnavailable,
            message: "Signed event effects lifecycle bundle is not loaded yet.".to_string(),
            hint: Some(
                "Publish the signed event effects lifecycle bundle or retry after the checker refreshes state."
                    .to_string(),
            ),
        }
    }

    pub fn policy_data_invalid(reason: impl Into<String>) -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::PolicyDataInvalid,
            message: reason.into(),
            hint: Some("Fix the signed event/effect lifecycle data.".to_string()),
        }
    }

    pub fn license_expired() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::LicenseExpired,
            message: "License has expired.".to_string(),
            hint: Some("Renew your license to continue.".to_string()),
        }
    }

    pub fn license_revoked() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::LicenseRevoked,
            message: "License has been revoked.".to_string(),
            hint: Some("Contact support for assistance.".to_string()),
        }
    }

    pub fn release_revoked() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::ReleaseRevoked,
            message: "This release has been revoked. Please upgrade.".to_string(),
            hint: Some("Get a fresh permission-for-this-device lease before retrying.".to_string()),
        }
    }

    pub fn rate_limited() -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::RateLimited,
            message: "Rate limit exceeded for this account.".to_string(),
            hint: Some("Wait before retrying.".to_string()),
        }
    }

    pub fn device_limit_exceeded(max_devices: u64) -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::DeviceLimitExceeded,
            message: format!(
                "Device limit exceeded. Maximum {} devices allowed for this license.",
                max_devices
            ),
            hint: Some(
                "Remove or deactivate an existing device before activating a new one.".to_string(),
            ),
        }
    }

    pub fn internal_error(msg: impl Into<String>) -> Self {
        Self {
            code: CheckLicenseOnlineErrorCode::InternalError,
            message: format!("Internal server error: {}", msg.into()),
            hint: Some("Contact support if this persists.".to_string()),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ErrorResponse {
    pub error: CheckLicenseOnlineError,
}

impl ErrorResponse {
    pub fn new(error: CheckLicenseOnlineError) -> Self {
        Self { error }
    }
}

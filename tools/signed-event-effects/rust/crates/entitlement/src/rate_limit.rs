// crates/entitlement/src/rate_limit.rs
//
// Rate Limiting — Contractual Limits
//
// Rate limits are contractual limits — enforced at the gate, not a security boundary.
// If the rate-limit store is unavailable, the gate ALLOWS the request
// (correctness > enforcement) but logs the anomaly.

use serde::{Deserialize, Serialize};

/// Rate limit configuration.
///
/// Contractual limits — enforced at the gate, not a security boundary.
/// If the rate-limit store is unavailable, the gate ALLOWS the request
/// (correctness > enforcement) but logs the anomaly.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RateLimitConfig {
    /// Maximum requests per window
    pub max_requests: u64,
    /// Window duration in seconds
    pub window_secs: u64,
}

/// Rate limit check result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RateLimitResult {
    /// Request is within limits
    Allowed { remaining: u64, reset_at: String },
    /// Request exceeds limits
    Exceeded {
        current_count: u64,
        limit: u64,
        retry_after_secs: u64,
    },
}

impl RateLimitConfig {
    /// Construct a rate limit from signed/configured policy data.
    pub fn new(max_requests: u64, window_secs: u64) -> Self {
        Self {
            max_requests,
            window_secs,
        }
    }

    /// Check if a request count is within limits.
    pub fn check(&self, current_count: u64, window_reset_at: &str) -> RateLimitResult {
        if current_count < self.max_requests {
            RateLimitResult::Allowed {
                remaining: self.max_requests - current_count - 1,
                reset_at: window_reset_at.to_string(),
            }
        } else {
            RateLimitResult::Exceeded {
                current_count,
                limit: self.max_requests,
                retry_after_secs: self.window_secs,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rate_limit_config_comes_from_data() {
        let config = RateLimitConfig::new(1000, 3600);
        assert_eq!(config.max_requests, 1000);
        assert_eq!(config.window_secs, 3600);
    }

    #[test]
    fn test_rate_limit_check_allowed() {
        let config = RateLimitConfig {
            max_requests: 100,
            window_secs: 3600,
        };

        let result = config.check(50, "2026-02-24T12:00:00Z");

        match result {
            RateLimitResult::Allowed {
                remaining,
                reset_at,
            } => {
                assert_eq!(remaining, 49);
                assert_eq!(reset_at, "2026-02-24T12:00:00Z");
            }
            _ => panic!("Expected Allowed result"),
        }
    }

    #[test]
    fn test_rate_limit_check_at_limit() {
        let config = RateLimitConfig {
            max_requests: 100,
            window_secs: 3600,
        };

        let result = config.check(100, "2026-02-24T12:00:00Z");

        match result {
            RateLimitResult::Exceeded {
                current_count,
                limit,
                retry_after_secs,
            } => {
                assert_eq!(current_count, 100);
                assert_eq!(limit, 100);
                assert_eq!(retry_after_secs, 3600);
            }
            _ => panic!("Expected Exceeded result"),
        }
    }

    #[test]
    fn test_rate_limit_check_exceeded() {
        let config = RateLimitConfig {
            max_requests: 100,
            window_secs: 3600,
        };

        let result = config.check(150, "2026-02-24T12:00:00Z");

        match result {
            RateLimitResult::Exceeded {
                current_count,
                limit,
                retry_after_secs,
            } => {
                assert_eq!(current_count, 150);
                assert_eq!(limit, 100);
                assert_eq!(retry_after_secs, 3600);
            }
            _ => panic!("Expected Exceeded result"),
        }
    }

    #[test]
    fn test_rate_limit_check_zero_count() {
        let config = RateLimitConfig {
            max_requests: 10,
            window_secs: 300,
        };

        let result = config.check(0, "2026-02-24T12:05:00Z");

        match result {
            RateLimitResult::Allowed {
                remaining,
                reset_at,
            } => {
                assert_eq!(remaining, 9);
                assert_eq!(reset_at, "2026-02-24T12:05:00Z");
            }
            _ => panic!("Expected Allowed result"),
        }
    }

    #[test]
    fn test_rate_limit_serialization_config() {
        let config = RateLimitConfig {
            max_requests: 500,
            window_secs: 1800,
        };

        let json = serde_json::to_string(&config).unwrap();
        let parsed: RateLimitConfig = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed.max_requests, 500);
        assert_eq!(parsed.window_secs, 1800);
    }

    #[test]
    fn test_rate_limit_serialization_result_allowed() {
        let result = RateLimitResult::Allowed {
            remaining: 42,
            reset_at: "2026-02-24T13:00:00Z".to_string(),
        };

        let json = serde_json::to_string(&result).unwrap();
        let parsed: RateLimitResult = serde_json::from_str(&json).unwrap();

        match parsed {
            RateLimitResult::Allowed {
                remaining,
                reset_at,
            } => {
                assert_eq!(remaining, 42);
                assert_eq!(reset_at, "2026-02-24T13:00:00Z");
            }
            _ => panic!("Expected Allowed result"),
        }
    }

    #[test]
    fn test_rate_limit_serialization_result_exceeded() {
        let result = RateLimitResult::Exceeded {
            current_count: 200,
            limit: 100,
            retry_after_secs: 1800,
        };

        let json = serde_json::to_string(&result).unwrap();
        let parsed: RateLimitResult = serde_json::from_str(&json).unwrap();

        match parsed {
            RateLimitResult::Exceeded {
                current_count,
                limit,
                retry_after_secs,
            } => {
                assert_eq!(current_count, 200);
                assert_eq!(limit, 100);
                assert_eq!(retry_after_secs, 1800);
            }
            _ => panic!("Expected Exceeded result"),
        }
    }
}

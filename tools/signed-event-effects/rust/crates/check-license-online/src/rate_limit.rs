use dashmap::DashMap;
/// In-memory sliding window rate limiter per license key hash.
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Instant;

#[derive(Clone)]
pub struct RateLimiter {
    // account hash -> VecDeque of request timestamps
    buckets: Arc<DashMap<String, VecDeque<Instant>>>,
    rpm_limit: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TooManyRequests;

impl RateLimiter {
    pub fn new(rpm_limit: u32) -> Self {
        Self {
            buckets: Arc::new(DashMap::new()),
            rpm_limit,
        }
    }

    /// Check if a request should be allowed and record it if so.
    /// Returns Ok(()) if allowed, Err(TooManyRequests) if the key is over limit.
    pub fn check_and_record(&self, account_hash: &str) -> Result<(), TooManyRequests> {
        let now = Instant::now();
        let window = std::time::Duration::from_secs(60);

        let mut entry = self.buckets.entry(account_hash.to_string()).or_default();
        let bucket = entry.value_mut();

        // Remove timestamps older than 1 minute
        while let Some(&timestamp) = bucket.front() {
            if now.duration_since(timestamp) > window {
                bucket.pop_front();
            } else {
                break;
            }
        }

        // Check if we've exceeded the limit
        if bucket.len() >= self.rpm_limit as usize {
            return Err(TooManyRequests);
        }

        // Add current timestamp
        bucket.push_back(now);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rate_limiter_allows_under_limit() {
        let limiter = RateLimiter::new(3);
        let key = "test_key";

        assert!(limiter.check_and_record(key).is_ok());
        assert!(limiter.check_and_record(key).is_ok());
        assert!(limiter.check_and_record(key).is_ok());
    }

    #[test]
    fn test_rate_limiter_blocks_over_limit() {
        let limiter = RateLimiter::new(2);
        let key = "test_key";

        assert!(limiter.check_and_record(key).is_ok());
        assert!(limiter.check_and_record(key).is_ok());
        assert!(limiter.check_and_record(key).is_err());
    }

    #[test]
    fn test_rate_limiter_independent_keys() {
        let limiter = RateLimiter::new(1);

        assert!(limiter.check_and_record("key1").is_ok());
        assert!(limiter.check_and_record("key1").is_err());

        assert!(limiter.check_and_record("key2").is_ok());
        assert!(limiter.check_and_record("key2").is_err());
    }
}

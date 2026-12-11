use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Arc;

use object_store::{
    ObjectStore, ObjectStoreError, ObjectStoreFuture, ObjectStoreMethod, ObjectToWrite,
    ShortLivedReadUrl,
};

type HmacSha256 = Hmac<Sha256>;

pub const SIGV4_OBJECT_STORE_METHOD: &str = "sigv4";

const SIGNATURE_ALGORITHM: &str = "AWS4-HMAC-SHA256";
const SIGNATURE_SERVICE: &str = "s3";
const SIGNATURE_REQUEST_KIND: &str = "aws4_request";

#[derive(Debug, Clone, Deserialize)]
pub struct SigV4ObjectStoreConfig {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub bucket: String,
    pub region: String,
    pub endpoint: String,
}

#[derive(Debug, Clone)]
pub struct SigV4ObjectStore {
    config: SigV4ObjectStoreConfig,
}

impl SigV4ObjectStore {
    pub fn new(config: SigV4ObjectStoreConfig) -> Self {
        Self { config }
    }
}

pub fn sigv4_object_store_method() -> ObjectStoreMethod {
    ObjectStoreMethod {
        name: SIGV4_OBJECT_STORE_METHOD,
        build: build_sigv4_object_store,
    }
}

fn build_sigv4_object_store(settings: &Value) -> Result<Arc<dyn ObjectStore>, ObjectStoreError> {
    let config: SigV4ObjectStoreConfig = serde_json::from_value(settings.clone())
        .map_err(|e| ObjectStoreError::InvalidSettings(e.to_string()))?;
    Ok(Arc::new(SigV4ObjectStore::new(config)))
}

impl ObjectStore for SigV4ObjectStore {
    fn read_object<'a>(&'a self, object_key: &'a str) -> ObjectStoreFuture<'a, Vec<u8>> {
        Box::pin(async move { read_object(&self.config, object_key).await })
    }

    fn write_object<'a>(
        &'a self,
        object: ObjectToWrite,
        bytes: Vec<u8>,
    ) -> ObjectStoreFuture<'a, ()> {
        Box::pin(async move { write_object(&self.config, &object, bytes).await })
    }

    fn build_read_url(
        &self,
        object_key: &str,
        ttl_secs: u64,
    ) -> Result<ShortLivedReadUrl, ObjectStoreError> {
        build_read_url(&self.config, object_key, ttl_secs)
    }
}

async fn read_object(
    config: &SigV4ObjectStoreConfig,
    object_key: &str,
) -> Result<Vec<u8>, ObjectStoreError> {
    let request = signed_request(config, Method::GET, object_key, None, None)?;
    let response = reqwest::Client::new()
        .get(request.url)
        .headers(request.headers)
        .send()
        .await
        .map_err(|e| ObjectStoreError::Request(e.to_string()))?;

    match response.status().as_u16() {
        200 => response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|e| ObjectStoreError::ReadBody(e.to_string())),
        404 => Err(ObjectStoreError::NotFound {
            object_key: object_key.to_string(),
        }),
        status => {
            let body = response
                .text()
                .await
                .unwrap_or_else(|_| "<unreadable response body>".to_string());
            Err(ObjectStoreError::Status {
                status,
                object_key: object_key.to_string(),
                body,
            })
        }
    }
}

async fn write_object(
    config: &SigV4ObjectStoreConfig,
    object: &ObjectToWrite,
    bytes: Vec<u8>,
) -> Result<(), ObjectStoreError> {
    let request = signed_request(
        config,
        Method::PUT,
        &object.object_key,
        Some(&object.content_type),
        Some(&bytes),
    )?;
    let response = reqwest::Client::new()
        .put(request.url)
        .headers(request.headers)
        .body(bytes)
        .send()
        .await
        .map_err(|e| ObjectStoreError::Request(e.to_string()))?;

    if response.status().is_success() {
        return Ok(());
    }

    let status = response.status().as_u16();
    let body = response
        .text()
        .await
        .unwrap_or_else(|_| "<unreadable response body>".to_string());
    Err(ObjectStoreError::Status {
        status,
        object_key: object.object_key.clone(),
        body,
    })
}

fn build_read_url(
    config: &SigV4ObjectStoreConfig,
    object_key: &str,
    ttl_secs: u64,
) -> Result<ShortLivedReadUrl, ObjectStoreError> {
    let endpoint = Endpoint::parse(&config.endpoint)?;
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let expires_in = ttl_secs.min(60);
    let credential_scope = credential_scope(&date_stamp, &config.region);
    let canonical_path = canonical_object_path(&config.bucket, object_key);
    let canonical_request = format!(
        "GET\n{}\n\nhost:{}\nx-amz-algorithm:{}\nx-amz-credential:{}/{}:{}\nx-amz-date:{}\nx-amz-expires:{}\n\nhost;x-amz-algorithm;x-amz-credential;x-amz-date;x-amz-expires\nUNSIGNED-PAYLOAD",
        canonical_path,
        endpoint.host,
        SIGNATURE_ALGORITHM,
        config.access_key_id,
        credential_scope,
        amz_date,
        amz_date,
        expires_in
    );
    let signature = sign_canonical_request(
        &canonical_request,
        &amz_date,
        &date_stamp,
        &config.region,
        &config.secret_access_key,
    )?;
    let url = format!(
        "{}{}?X-Amz-Algorithm={}&X-Amz-Credential={}/{}&X-Amz-Date={}&X-Amz-Expires={}&X-Amz-SignedHeaders=host&X-Amz-Signature={}",
        endpoint.base_url,
        canonical_path,
        SIGNATURE_ALGORITHM,
        config.access_key_id,
        credential_scope,
        amz_date,
        expires_in,
        signature
    );
    let expires_at = (now + chrono::Duration::seconds(expires_in as i64))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    Ok(ShortLivedReadUrl { url, expires_at })
}

struct SignedRequest {
    url: String,
    headers: reqwest::header::HeaderMap,
}

fn signed_request(
    config: &SigV4ObjectStoreConfig,
    method: Method,
    object_key: &str,
    content_type: Option<&str>,
    body: Option<&[u8]>,
) -> Result<SignedRequest, ObjectStoreError> {
    let endpoint = Endpoint::parse(&config.endpoint)?;
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let canonical_path = canonical_object_path(&config.bucket, object_key);
    let url = format!("{}{}", endpoint.base_url, canonical_path);
    let payload_hash = hex::encode(Sha256::digest(body.unwrap_or_default()));

    let mut canonical_headers = String::new();
    let mut signed_headers = vec!["host"];
    if let Some(content_type) = content_type {
        canonical_headers.push_str(&format!("content-type:{}\n", content_type));
        signed_headers.insert(0, "content-type");
    }
    canonical_headers.push_str(&format!("host:{}\n", endpoint.host));
    if content_type.is_some() {
        canonical_headers.push_str(&format!("x-amz-content-sha256:{}\n", payload_hash));
        signed_headers.push("x-amz-content-sha256");
    }
    canonical_headers.push_str(&format!("x-amz-date:{}\n", amz_date));
    signed_headers.push("x-amz-date");
    let signed_headers = signed_headers.join(";");
    let canonical_request = format!(
        "{}\n{}\n\n{}\n{}\n{}",
        method.as_str(),
        canonical_path,
        canonical_headers,
        signed_headers,
        payload_hash
    );
    let credential_scope = credential_scope(&date_stamp, &config.region);
    let signature = sign_canonical_request(
        &canonical_request,
        &amz_date,
        &date_stamp,
        &config.region,
        &config.secret_access_key,
    )?;
    let authorization = format!(
        "{} Credential={}/{},SignedHeaders={},Signature={}",
        SIGNATURE_ALGORITHM, config.access_key_id, credential_scope, signed_headers, signature
    );

    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("host", header_value(&endpoint.host)?);
    headers.insert("x-amz-date", header_value(&amz_date)?);
    headers.insert("authorization", header_value(&authorization)?);
    if let Some(content_type) = content_type {
        headers.insert("content-type", header_value(content_type)?);
        headers.insert("x-amz-content-sha256", header_value(&payload_hash)?);
    }
    Ok(SignedRequest { url, headers })
}

fn sign_canonical_request(
    canonical_request: &str,
    amz_date: &str,
    date_stamp: &str,
    region: &str,
    secret_access_key: &str,
) -> Result<String, ObjectStoreError> {
    let credential_scope = credential_scope(date_stamp, region);
    let canonical_request_hash = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let string_to_sign = format!(
        "{}\n{}\n{}\n{}",
        SIGNATURE_ALGORITHM, amz_date, credential_scope, canonical_request_hash
    );
    let signing_key = signing_key(secret_access_key, date_stamp, region)?;
    let mut mac = HmacSha256::new_from_slice(&signing_key)
        .map_err(|_| ObjectStoreError::Signing("HMAC init failed".to_string()))?;
    mac.update(string_to_sign.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn signing_key(secret: &str, date_stamp: &str, region: &str) -> Result<Vec<u8>, ObjectStoreError> {
    let mut k_date = HmacSha256::new_from_slice(format!("AWS4{}", secret).as_bytes())
        .map_err(|_| ObjectStoreError::Signing("HMAC init failed".to_string()))?;
    k_date.update(date_stamp.as_bytes());
    let k_date = k_date.finalize().into_bytes();

    let mut k_region = HmacSha256::new_from_slice(&k_date)
        .map_err(|_| ObjectStoreError::Signing("HMAC init failed".to_string()))?;
    k_region.update(region.as_bytes());
    let k_region = k_region.finalize().into_bytes();

    let mut k_service = HmacSha256::new_from_slice(&k_region)
        .map_err(|_| ObjectStoreError::Signing("HMAC init failed".to_string()))?;
    k_service.update(SIGNATURE_SERVICE.as_bytes());
    let k_service = k_service.finalize().into_bytes();

    let mut k_signing = HmacSha256::new_from_slice(&k_service)
        .map_err(|_| ObjectStoreError::Signing("HMAC init failed".to_string()))?;
    k_signing.update(SIGNATURE_REQUEST_KIND.as_bytes());
    Ok(k_signing.finalize().into_bytes().to_vec())
}

fn credential_scope(date_stamp: &str, region: &str) -> String {
    format!(
        "{}/{}/{}/{}",
        date_stamp, region, SIGNATURE_SERVICE, SIGNATURE_REQUEST_KIND
    )
}

fn canonical_object_path(bucket: &str, object_key: &str) -> String {
    format!(
        "/{}/{}",
        bucket.trim_matches('/'),
        uri_encode_path(object_key.trim_start_matches('/'))
    )
}

fn uri_encode_path(path: &str) -> String {
    path.split('/')
        .map(uri_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn uri_encode_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn header_value(value: &str) -> Result<reqwest::header::HeaderValue, ObjectStoreError> {
    reqwest::header::HeaderValue::from_str(value)
        .map_err(|e| ObjectStoreError::Signing(format!("invalid header value: {}", e)))
}

struct Endpoint {
    base_url: String,
    host: String,
}

impl Endpoint {
    fn parse(raw: &str) -> Result<Self, ObjectStoreError> {
        let trimmed = raw.trim_end_matches('/');
        let host = trimmed
            .strip_prefix("https://")
            .or_else(|| trimmed.strip_prefix("http://"))
            .ok_or_else(|| ObjectStoreError::InvalidEndpoint(raw.to_string()))?;
        Ok(Self {
            base_url: trimmed.to_string(),
            host: host.to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> SigV4ObjectStoreConfig {
        SigV4ObjectStoreConfig {
            access_key_id: "test_key".to_string(),
            secret_access_key: "test_secret".to_string(),
            bucket: "artifact-bucket".to_string(),
            region: "test-region".to_string(),
            endpoint: "https://object-store.example.test".to_string(),
        }
    }

    #[test]
    fn read_url_uses_configured_object_store() {
        let url = build_read_url(&config(), "abc123", 60).unwrap();
        assert!(url
            .url
            .starts_with("https://object-store.example.test/artifact-bucket/abc123"));
        assert!(url.url.contains("X-Amz-Expires=60"));
    }

    #[test]
    fn read_url_ttl_is_capped() {
        let url = build_read_url(&config(), "abc123", 120).unwrap();
        assert!(url.url.contains("X-Amz-Expires=60"));
    }

    #[test]
    fn object_keys_are_uri_encoded_for_sigv4_paths() {
        assert_eq!(
            canonical_object_path("artifact-bucket", "1f:abc/space key.json"),
            "/artifact-bucket/1f%3Aabc/space%20key.json"
        );
        let url = build_read_url(&config(), "1f:abc", 60).unwrap();
        assert!(url
            .url
            .starts_with("https://object-store.example.test/artifact-bucket/1f%3Aabc?"));
    }
}

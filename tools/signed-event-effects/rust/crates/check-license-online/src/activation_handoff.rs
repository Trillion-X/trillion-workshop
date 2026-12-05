//! Durable, single-use browser-to-device activation handoff.
//!
//! The hosted browser receives only an opaque code. The signed eligibility
//! assertion and provisioning receipt remain server-side until the local Runtime
//! Kit proves possession of the PKCE verifier. Only a SHA-256 hash of the code is
//! persisted, and consumption is an append-only state transition.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::path::PathBuf;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use event_state_store::{
    EventProjector, EventStateStore, EventStateStoreConfig, EventStateStoreError,
    InMemoryEventStateStore,
};
use fs2::FileExt;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::error::CheckLicenseOnlineError;
use crate::provisioning::{EligibilityAssertion, ProvisionRuntimeGrantResponse};

pub const PKCE_METHOD_S256: &str = "S256";
const HANDOFF_STORE_NAMESPACE: &str = "check-license-online.activation-handoff.v1";
const CODE_BYTE_COUNT: usize = 32;
const ISSUE_ATTEMPTS: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeActivationHandoffRequest {
    pub code_challenge: String,
    pub code_challenge_method: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeActivationHandoffCode {
    pub code: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProvisionRuntimeGrantHandoffResponse {
    pub handoff: RuntimeActivationHandoffCode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExchangeRuntimeActivationRequest {
    pub code: String,
    pub code_verifier: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExchangeRuntimeActivationResponse {
    pub schema: String,
    pub eligibility_assertion: EligibilityAssertion,
    pub provisioning_receipt: ProvisionRuntimeGrantResponse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivationHandoffMaterial {
    pub eligibility_assertion: EligibilityAssertion,
    pub provisioning_receipt: ProvisionRuntimeGrantResponse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum ActivationHandoffEvent {
    Issued {
        event_id: String,
        handoff_id: String,
        code_hash: String,
        code_challenge: String,
        license_account_id: String,
        device_public_key_hash: String,
        manifest_policy_id: String,
        issued_at: i64,
        expires_at: i64,
        material_key_id: String,
        material_nonce_b64: String,
        material_ciphertext_b64: String,
    },
    Consumed {
        event_id: String,
        code_hash: String,
        consumed_at: i64,
    },
}

impl ActivationHandoffEvent {
    fn event_id(&self) -> &str {
        match self {
            Self::Issued { event_id, .. } | Self::Consumed { event_id, .. } => event_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoredActivationHandoff {
    handoff_id: String,
    code_challenge: String,
    license_account_id: String,
    device_public_key_hash: String,
    manifest_policy_id: String,
    issued_at: i64,
    expires_at: i64,
    material_key_id: String,
    material_nonce_b64: String,
    material_ciphertext_b64: String,
    consumed_at: Option<i64>,
}

#[derive(Debug, Serialize)]
struct ActivationHandoffAad<'a> {
    schema: &'static str,
    handoff_id: &'a str,
    code_challenge: &'a str,
    license_account_id: &'a str,
    device_public_key_hash: &'a str,
    manifest_policy_id: &'a str,
    issued_at: i64,
    expires_at: i64,
    material_key_id: &'a str,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct ActivationHandoffProjectionState {
    by_code_hash: BTreeMap<String, StoredActivationHandoff>,
}

#[derive(Debug, Clone, Copy)]
struct ActivationHandoffProjector;

impl EventProjector<ActivationHandoffEvent> for ActivationHandoffProjector {
    type State = ActivationHandoffProjectionState;

    fn event_id<'a>(&self, event: &'a ActivationHandoffEvent) -> &'a str {
        event.event_id()
    }

    fn event_hash(&self, event: &ActivationHandoffEvent) -> Result<String, EventStateStoreError> {
        let bytes = serde_json::to_vec(event)
            .map_err(|error| EventStateStoreError::Serialize(error.to_string()))?;
        Ok(bitfield_crypto::Multihash::hash(&bytes).to_code_hex())
    }

    fn validate(&self, state: &Self::State, event: &ActivationHandoffEvent) -> Result<(), String> {
        match event {
            ActivationHandoffEvent::Issued {
                code_hash,
                handoff_id,
                code_challenge,
                license_account_id,
                device_public_key_hash,
                manifest_policy_id,
                issued_at,
                expires_at,
                material_key_id,
                material_nonce_b64,
                material_ciphertext_b64,
                ..
            } => {
                if state.by_code_hash.contains_key(code_hash) {
                    return Err("activation handoff code hash already exists".to_string());
                }
                if expires_at <= issued_at {
                    return Err("activation handoff expiry must follow issue time".to_string());
                }
                if handoff_id.is_empty()
                    || code_challenge.is_empty()
                    || license_account_id.is_empty()
                    || device_public_key_hash.is_empty()
                    || manifest_policy_id.is_empty()
                    || material_key_id.is_empty()
                    || material_nonce_b64.is_empty()
                    || material_ciphertext_b64.is_empty()
                {
                    return Err("activation handoff sealed record is incomplete".to_string());
                }
            }
            ActivationHandoffEvent::Consumed { code_hash, .. } => {
                let stored = state
                    .by_code_hash
                    .get(code_hash)
                    .ok_or_else(|| "activation handoff does not exist".to_string())?;
                if stored.consumed_at.is_some() {
                    return Err("activation handoff was already consumed".to_string());
                }
            }
        }
        Ok(())
    }

    fn apply(&self, state: &mut Self::State, event: ActivationHandoffEvent) {
        match event {
            ActivationHandoffEvent::Issued {
                handoff_id,
                code_hash,
                code_challenge,
                license_account_id,
                device_public_key_hash,
                manifest_policy_id,
                issued_at,
                expires_at,
                material_key_id,
                material_nonce_b64,
                material_ciphertext_b64,
                ..
            } => {
                state.by_code_hash.insert(
                    code_hash,
                    StoredActivationHandoff {
                        handoff_id,
                        code_challenge,
                        license_account_id,
                        device_public_key_hash,
                        manifest_policy_id,
                        issued_at,
                        expires_at,
                        material_key_id,
                        material_nonce_b64,
                        material_ciphertext_b64,
                        consumed_at: None,
                    },
                );
            }
            ActivationHandoffEvent::Consumed {
                code_hash,
                consumed_at,
                ..
            } => {
                if let Some(stored) = state.by_code_hash.get_mut(&code_hash) {
                    stored.consumed_at = Some(consumed_at);
                }
            }
        }
    }
}

pub trait ActivationHandoffStore: Send + Sync {
    fn issue(
        &self,
        request: &RuntimeActivationHandoffRequest,
        material: ActivationHandoffMaterial,
        now_unix: i64,
        ttl_secs: i64,
    ) -> Result<RuntimeActivationHandoffCode, CheckLicenseOnlineError>;

    fn consume(
        &self,
        request: &ExchangeRuntimeActivationRequest,
        now_unix: i64,
    ) -> Result<ActivationHandoffMaterial, CheckLicenseOnlineError>;
}

trait HandoffEventStore: Send + Sync {
    fn append(&self, event: ActivationHandoffEvent) -> Result<(), EventStateStoreError>;
    fn get(&self, code_hash: &str)
        -> Result<Option<StoredActivationHandoff>, EventStateStoreError>;
}

struct FileHandoffEventStore {
    store: EventStateStore<ActivationHandoffEvent, ActivationHandoffProjector>,
}

impl HandoffEventStore for FileHandoffEventStore {
    fn append(&self, event: ActivationHandoffEvent) -> Result<(), EventStateStoreError> {
        self.store.append(event).map(|_| ())
    }

    fn get(
        &self,
        code_hash: &str,
    ) -> Result<Option<StoredActivationHandoff>, EventStateStoreError> {
        self.store
            .with_state(|state| state.by_code_hash.get(code_hash).cloned())
    }
}

struct MemoryHandoffEventStore {
    store: InMemoryEventStateStore<ActivationHandoffEvent, ActivationHandoffProjector>,
}

impl HandoffEventStore for MemoryHandoffEventStore {
    fn append(&self, event: ActivationHandoffEvent) -> Result<(), EventStateStoreError> {
        self.store.append(event).map(|_| ())
    }

    fn get(
        &self,
        code_hash: &str,
    ) -> Result<Option<StoredActivationHandoff>, EventStateStoreError> {
        self.store
            .with_state(|state| state.by_code_hash.get(code_hash).cloned())
    }
}

pub struct DurableActivationHandoffStore {
    store: Box<dyn HandoffEventStore>,
    key: [u8; 32],
    key_id: String,
    _writer_lock: File,
}

impl DurableActivationHandoffStore {
    pub fn open(
        path: impl Into<PathBuf>,
        key: [u8; 32],
        key_id: impl Into<String>,
    ) -> Result<Self, CheckLicenseOnlineError> {
        let path = path.into();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                tracing::error!("create activation handoff store parent: {error}");
                CheckLicenseOnlineError::activation_handoff_unavailable()
            })?;
        }
        let mut lock_name = path.as_os_str().to_os_string();
        lock_name.push(".writer.lock");
        let writer_lock = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(PathBuf::from(lock_name))
            .map_err(|error| {
                tracing::error!("open activation handoff writer lock: {error}");
                CheckLicenseOnlineError::activation_handoff_unavailable()
            })?;
        set_private_file_mode(&writer_lock).map_err(|error| {
            tracing::error!("protect activation handoff writer lock: {error}");
            CheckLicenseOnlineError::activation_handoff_unavailable()
        })?;
        writer_lock.try_lock_exclusive().map_err(|error| {
            tracing::error!("activation handoff writer authority already held: {error}");
            CheckLicenseOnlineError::activation_handoff_unavailable()
        })?;
        let config = EventStateStoreConfig::new(path, HANDOFF_STORE_NAMESPACE);
        let store = EventStateStore::open(config, ActivationHandoffProjector)
            .map_err(internal_store_error)?;
        Ok(Self {
            store: Box::new(FileHandoffEventStore { store }),
            key,
            key_id: key_id.into(),
            _writer_lock: writer_lock,
        })
    }
}

#[cfg(unix)]
fn set_private_file_mode(file: &File) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_private_file_mode(_file: &File) -> std::io::Result<()> {
    Ok(())
}

pub struct InMemoryActivationHandoffStore {
    store: Box<dyn HandoffEventStore>,
    key: [u8; 32],
    key_id: String,
}

impl InMemoryActivationHandoffStore {
    pub fn new() -> Self {
        Self {
            store: Box::new(MemoryHandoffEventStore {
                store: InMemoryEventStateStore::new(
                    HANDOFF_STORE_NAMESPACE,
                    ActivationHandoffProjector,
                ),
            }),
            key: [7_u8; 32],
            key_id: "test-handoff-key".to_string(),
        }
    }
}

impl Default for InMemoryActivationHandoffStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ActivationHandoffStore for DurableActivationHandoffStore {
    fn issue(
        &self,
        request: &RuntimeActivationHandoffRequest,
        material: ActivationHandoffMaterial,
        now_unix: i64,
        ttl_secs: i64,
    ) -> Result<RuntimeActivationHandoffCode, CheckLicenseOnlineError> {
        issue(
            &*self.store,
            &self.key,
            &self.key_id,
            request,
            material,
            now_unix,
            ttl_secs,
        )
    }

    fn consume(
        &self,
        request: &ExchangeRuntimeActivationRequest,
        now_unix: i64,
    ) -> Result<ActivationHandoffMaterial, CheckLicenseOnlineError> {
        consume(&*self.store, &self.key, &self.key_id, request, now_unix)
    }
}

impl ActivationHandoffStore for InMemoryActivationHandoffStore {
    fn issue(
        &self,
        request: &RuntimeActivationHandoffRequest,
        material: ActivationHandoffMaterial,
        now_unix: i64,
        ttl_secs: i64,
    ) -> Result<RuntimeActivationHandoffCode, CheckLicenseOnlineError> {
        issue(
            &*self.store,
            &self.key,
            &self.key_id,
            request,
            material,
            now_unix,
            ttl_secs,
        )
    }

    fn consume(
        &self,
        request: &ExchangeRuntimeActivationRequest,
        now_unix: i64,
    ) -> Result<ActivationHandoffMaterial, CheckLicenseOnlineError> {
        consume(&*self.store, &self.key, &self.key_id, request, now_unix)
    }
}

fn issue(
    store: &dyn HandoffEventStore,
    key: &[u8; 32],
    key_id: &str,
    request: &RuntimeActivationHandoffRequest,
    material: ActivationHandoffMaterial,
    now_unix: i64,
    ttl_secs: i64,
) -> Result<RuntimeActivationHandoffCode, CheckLicenseOnlineError> {
    validate_challenge(request)?;
    if !(30..=600).contains(&ttl_secs) {
        return Err(CheckLicenseOnlineError::internal_error(
            "activation handoff TTL is outside the 30..=600 second safety bound",
        ));
    }
    validate_material_bindings(&material)?;
    let configured_expiry = now_unix.checked_add(ttl_secs).ok_or_else(|| {
        CheckLicenseOnlineError::internal_error("activation handoff expiry overflow")
    })?;
    let expires_at = configured_expiry.min(material.eligibility_assertion.payload.expires_at);
    if expires_at <= now_unix {
        return Err(CheckLicenseOnlineError::invalid_request(
            "eligibility assertion expires before the activation handoff can be issued",
        ));
    }

    for _ in 0..ISSUE_ATTEMPTS {
        let mut bytes = [0_u8; CODE_BYTE_COUNT];
        rand::rng().fill_bytes(&mut bytes);
        let code = URL_SAFE_NO_PAD.encode(bytes);
        let code_hash = hash_code(&code);
        let handoff_id = Uuid::new_v4().to_string();
        let bindings = &material.eligibility_assertion.payload;
        let aad = ActivationHandoffAad {
            schema: "bitfield.runtime-activation-handoff.v1",
            handoff_id: &handoff_id,
            code_challenge: &request.code_challenge,
            license_account_id: &bindings.license_account_id,
            device_public_key_hash: &bindings.device_public_key_hash,
            manifest_policy_id: &bindings.manifest_policy_id,
            issued_at: now_unix,
            expires_at,
            material_key_id: key_id,
        };
        let (material_nonce_b64, material_ciphertext_b64) = seal_material(key, &aad, &material)?;
        let event = ActivationHandoffEvent::Issued {
            event_id: format!("activation-handoff:issue:{code_hash}"),
            handoff_id,
            code_hash,
            code_challenge: request.code_challenge.clone(),
            license_account_id: bindings.license_account_id.clone(),
            device_public_key_hash: bindings.device_public_key_hash.clone(),
            manifest_policy_id: bindings.manifest_policy_id.clone(),
            issued_at: now_unix,
            expires_at,
            material_key_id: key_id.to_string(),
            material_nonce_b64,
            material_ciphertext_b64,
        };
        match store.append(event) {
            Ok(()) => return Ok(RuntimeActivationHandoffCode { code, expires_at }),
            Err(EventStateStoreError::ConflictingEventMaterial { .. })
            | Err(EventStateStoreError::ProjectionRejected(_)) => continue,
            Err(error) => return Err(internal_store_error(error)),
        }
    }

    Err(CheckLicenseOnlineError::internal_error(
        "could not allocate a unique activation handoff code",
    ))
}

fn consume(
    store: &dyn HandoffEventStore,
    key: &[u8; 32],
    key_id: &str,
    request: &ExchangeRuntimeActivationRequest,
    now_unix: i64,
) -> Result<ActivationHandoffMaterial, CheckLicenseOnlineError> {
    validate_code(&request.code)?;
    validate_verifier(&request.code_verifier)?;

    let code_hash = hash_code(&request.code);
    let stored = store
        .get(&code_hash)
        .map_err(internal_store_error)?
        .ok_or_else(activation_handoff_denied)?;

    let presented_challenge = pkce_challenge(&request.code_verifier);
    let challenge_matches: bool = stored
        .code_challenge
        .as_bytes()
        .ct_eq(presented_challenge.as_bytes())
        .into();
    if !challenge_matches || stored.consumed_at.is_some() || now_unix >= stored.expires_at {
        return Err(activation_handoff_denied());
    }

    if stored.material_key_id != key_id {
        return Err(CheckLicenseOnlineError::activation_handoff_unavailable());
    }
    let aad = ActivationHandoffAad {
        schema: "bitfield.runtime-activation-handoff.v1",
        handoff_id: &stored.handoff_id,
        code_challenge: &stored.code_challenge,
        license_account_id: &stored.license_account_id,
        device_public_key_hash: &stored.device_public_key_hash,
        manifest_policy_id: &stored.manifest_policy_id,
        issued_at: stored.issued_at,
        expires_at: stored.expires_at,
        material_key_id: &stored.material_key_id,
    };
    let material = open_material(key, &aad, &stored)?;
    validate_material_bindings(&material)?;
    if material.eligibility_assertion.payload.license_account_id != stored.license_account_id
        || material
            .eligibility_assertion
            .payload
            .device_public_key_hash
            != stored.device_public_key_hash
        || material.eligibility_assertion.payload.manifest_policy_id != stored.manifest_policy_id
    {
        return Err(CheckLicenseOnlineError::activation_handoff_unavailable());
    }

    let consume_event = ActivationHandoffEvent::Consumed {
        // Fresh event id is deliberate: replay must reach projector validation,
        // never EventStateStore's identical-event idempotency fast path.
        event_id: format!("activation-handoff:consume:{code_hash}:{}", Uuid::new_v4()),
        code_hash,
        consumed_at: now_unix,
    };
    store.append(consume_event).map_err(|error| match error {
        EventStateStoreError::ProjectionRejected(_)
        | EventStateStoreError::ConflictingEventMaterial { .. } => activation_handoff_denied(),
        other => internal_store_error(other),
    })?;

    Ok(material)
}

pub fn derive_handoff_aead_key(signing_key_hex: &str) -> Result<[u8; 32], CheckLicenseOnlineError> {
    let signing_key = hex::decode(signing_key_hex).map_err(|_| {
        CheckLicenseOnlineError::internal_error("activation handoff key source is invalid")
    })?;
    if signing_key.len() != 32 {
        return Err(CheckLicenseOnlineError::internal_error(
            "activation handoff key source must be 32 bytes",
        ));
    }
    let mut key_material = [0u8; 32];
    key_material.copy_from_slice(&signing_key);
    Ok(bitfield_crypto::advanced::blake3::derive_key(
        "bitfield activation-handoff aead key derived from the service signing key",
        &key_material,
    ))
}

pub fn handoff_key_id(key: &[u8; 32]) -> String {
    let identity = bitfield_crypto::Multihash::hash(key);
    format!(
        "activation-handoff-key:{}",
        hex::encode(&identity.as_bytes()[..8])
    )
}

fn validate_material_bindings(
    material: &ActivationHandoffMaterial,
) -> Result<(), CheckLicenseOnlineError> {
    let assertion = &material.eligibility_assertion.payload;
    let receipt = &material.provisioning_receipt;
    if assertion.license_account_id != receipt.license_account_id
        || assertion.device_public_key_hash != receipt.device_public_key_hash
        || assertion.manifest_policy_id != receipt.manifest_policy_id
    {
        return Err(CheckLicenseOnlineError::internal_error(
            "activation handoff assertion and provisioning receipt bindings diverge",
        ));
    }
    Ok(())
}

fn seal_material(
    key: &[u8; 32],
    aad: &ActivationHandoffAad<'_>,
    material: &ActivationHandoffMaterial,
) -> Result<(String, String), CheckLicenseOnlineError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    let mut nonce_bytes = [0_u8; 12];
    rand::rng().fill_bytes(&mut nonce_bytes);
    let aad_bytes = serde_json::to_vec(aad)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    let plaintext = serde_json::to_vec(material)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &plaintext,
                aad: &aad_bytes,
            },
        )
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    Ok((
        URL_SAFE_NO_PAD.encode(nonce_bytes),
        URL_SAFE_NO_PAD.encode(ciphertext),
    ))
}

fn open_material(
    key: &[u8; 32],
    aad: &ActivationHandoffAad<'_>,
    stored: &StoredActivationHandoff,
) -> Result<ActivationHandoffMaterial, CheckLicenseOnlineError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    let nonce = URL_SAFE_NO_PAD
        .decode(&stored.material_nonce_b64)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    let ciphertext = URL_SAFE_NO_PAD
        .decode(&stored.material_ciphertext_b64)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    if nonce.len() != 12 {
        return Err(CheckLicenseOnlineError::activation_handoff_unavailable());
    }
    let aad_bytes = serde_json::to_vec(aad)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: &aad_bytes,
            },
        )
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())?;
    serde_json::from_slice(&plaintext)
        .map_err(|_| CheckLicenseOnlineError::activation_handoff_unavailable())
}

fn validate_challenge(
    request: &RuntimeActivationHandoffRequest,
) -> Result<(), CheckLicenseOnlineError> {
    if request.code_challenge_method != PKCE_METHOD_S256 {
        return Err(CheckLicenseOnlineError::invalid_request(
            "code_challenge_method must be S256",
        ));
    }
    if request.code_challenge.len() != 43 || !is_base64url(&request.code_challenge) {
        return Err(CheckLicenseOnlineError::invalid_request(
            "code_challenge must be an unpadded base64url SHA-256 digest",
        ));
    }
    Ok(())
}

fn validate_code(code: &str) -> Result<(), CheckLicenseOnlineError> {
    if code.len() != 43 || !is_base64url(code) {
        return Err(activation_handoff_denied());
    }
    Ok(())
}

fn validate_verifier(verifier: &str) -> Result<(), CheckLicenseOnlineError> {
    let len = verifier.len();
    if !(43..=128).contains(&len)
        || !verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~'))
    {
        return Err(activation_handoff_denied());
    }
    Ok(())
}

fn is_base64url(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn hash_code(code: &str) -> String {
    bitfield_crypto::Multihash::hash(code.as_bytes()).to_code_hex()
}

pub fn activation_code_rate_bucket(code: &str) -> String {
    hash_code(code)
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn activation_handoff_denied() -> CheckLicenseOnlineError {
    CheckLicenseOnlineError::invalid_grant()
}

fn internal_store_error(error: EventStateStoreError) -> CheckLicenseOnlineError {
    tracing::error!("activation handoff store unavailable: {error}");
    CheckLicenseOnlineError::activation_handoff_unavailable()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provisioning::{EligibilityAssertionPayload, ProvisionRuntimeGrantResponse};

    fn material() -> ActivationHandoffMaterial {
        ActivationHandoffMaterial {
            eligibility_assertion: EligibilityAssertion {
                payload: EligibilityAssertionPayload {
                    assertion_id: "assertion-1".to_string(),
                    license_account_id: "account-1".to_string(),
                    manifest_policy_id: "policy-1".to_string(),
                    device_public_key_hash: "device-1".to_string(),
                    issued_at: 90,
                    expires_at: 300,
                },
                signer_id: "portal".to_string(),
                signature_hex: "aa".repeat(64),
            },
            provisioning_receipt: ProvisionRuntimeGrantResponse {
                license_account_id: "account-1".to_string(),
                device_public_key_hash: "device-1".to_string(),
                manifest_policy_id: "policy-1".to_string(),
                grant_id: "grant-1".to_string(),
                activation_id: "activation-1".to_string(),
                event_id: "event-1".to_string(),
                accepted_event_count_after_append: Some(1),
            },
        }
    }

    fn request(verifier: &str) -> RuntimeActivationHandoffRequest {
        RuntimeActivationHandoffRequest {
            code_challenge: pkce_challenge(verifier),
            code_challenge_method: PKCE_METHOD_S256.to_string(),
        }
    }

    #[test]
    fn exchanges_once_with_the_matching_pkce_verifier() {
        let store = InMemoryActivationHandoffStore::new();
        let verifier = "a".repeat(64);
        let issued = store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        let exchange = ExchangeRuntimeActivationRequest {
            code: issued.code.clone(),
            code_verifier: verifier,
        };

        assert_eq!(store.consume(&exchange, 101).unwrap(), material());
        assert!(store.consume(&exchange, 102).is_err());
    }

    #[test]
    fn wrong_verifier_does_not_consume_the_code() {
        let store = InMemoryActivationHandoffStore::new();
        let verifier = "b".repeat(64);
        let issued = store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();

        assert!(store
            .consume(
                &ExchangeRuntimeActivationRequest {
                    code: issued.code.clone(),
                    code_verifier: "c".repeat(64),
                },
                101,
            )
            .is_err());
        assert_eq!(
            store
                .consume(
                    &ExchangeRuntimeActivationRequest {
                        code: issued.code,
                        code_verifier: verifier,
                    },
                    102,
                )
                .unwrap(),
            material()
        );
    }

    #[test]
    fn expired_code_is_denied() {
        let store = InMemoryActivationHandoffStore::new();
        let verifier = "d".repeat(64);
        let issued = store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        assert!(store
            .consume(
                &ExchangeRuntimeActivationRequest {
                    code: issued.code,
                    code_verifier: verifier,
                },
                220,
            )
            .is_err());
    }

    #[test]
    fn unknown_wrong_verifier_expired_and_replayed_grants_are_publicly_identical() {
        let canonical_error =
            serde_json::to_vec(&CheckLicenseOnlineError::invalid_grant()).unwrap();
        let verifier = "j".repeat(64);

        let unknown_store = InMemoryActivationHandoffStore::new();
        let unknown = unknown_store
            .consume(
                &ExchangeRuntimeActivationRequest {
                    code: "k".repeat(43),
                    code_verifier: verifier.clone(),
                },
                101,
            )
            .unwrap_err();

        let wrong_store = InMemoryActivationHandoffStore::new();
        let wrong_code = wrong_store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        let wrong = wrong_store
            .consume(
                &ExchangeRuntimeActivationRequest {
                    code: wrong_code.code,
                    code_verifier: "l".repeat(64),
                },
                101,
            )
            .unwrap_err();

        let expired_store = InMemoryActivationHandoffStore::new();
        let expired_code = expired_store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        let expired = expired_store
            .consume(
                &ExchangeRuntimeActivationRequest {
                    code: expired_code.code,
                    code_verifier: verifier.clone(),
                },
                220,
            )
            .unwrap_err();

        let replay_store = InMemoryActivationHandoffStore::new();
        let replay_code = replay_store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        let replay_request = ExchangeRuntimeActivationRequest {
            code: replay_code.code,
            code_verifier: verifier,
        };
        replay_store.consume(&replay_request, 101).unwrap();
        let replay = replay_store.consume(&replay_request, 102).unwrap_err();

        for error in [unknown, wrong, expired, replay] {
            assert_eq!(serde_json::to_vec(&error).unwrap(), canonical_error);
        }
    }

    #[test]
    fn rejects_plain_pkce_and_unknown_json_fields() {
        let invalid = RuntimeActivationHandoffRequest {
            code_challenge: "x".repeat(43),
            code_challenge_method: "plain".to_string(),
        };
        assert!(validate_challenge(&invalid).is_err());
        assert!(
            serde_json::from_value::<ExchangeRuntimeActivationRequest>(serde_json::json!({
                "code": "a".repeat(43),
                "code_verifier": "b".repeat(64),
                "eligibility_assertion": {}
            }))
            .is_err()
        );
    }

    #[test]
    fn expiry_is_bounded_by_the_signed_assertion_and_bindings_must_match() {
        let store = InMemoryActivationHandoffStore::new();
        let verifier = "f".repeat(64);
        let issued = store
            .issue(&request(&verifier), material(), 100, 600)
            .unwrap();
        assert_eq!(issued.expires_at, 300);

        let mut mismatched = material();
        mismatched.provisioning_receipt.license_account_id = "account-other".to_string();
        assert!(store
            .issue(&request(&verifier), mismatched, 100, 120)
            .is_err());
    }

    #[test]
    fn durable_store_contains_no_plaintext_code_verifier_assertion_or_receipt() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("handoffs.log");
        let key = [9_u8; 32];
        let store = DurableActivationHandoffStore::open(&path, key, "test-key").unwrap();
        let verifier = "g".repeat(64);
        let issued = store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        let exchange = ExchangeRuntimeActivationRequest {
            code: issued.code.clone(),
            code_verifier: verifier.clone(),
        };
        store.consume(&exchange, 101).unwrap();
        drop(store);

        let bytes = std::fs::read(path).unwrap();
        let raw = String::from_utf8_lossy(&bytes);
        for forbidden in [
            issued.code.as_str(),
            verifier.as_str(),
            "assertion-1",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "grant-1",
            "event-1",
        ] {
            assert!(!raw.contains(forbidden), "durable log leaked {forbidden}");
        }
    }

    #[test]
    fn concurrent_exchange_has_exactly_one_winner() {
        let store = std::sync::Arc::new(InMemoryActivationHandoffStore::new());
        let verifier = "h".repeat(64);
        let issued = store
            .issue(&request(&verifier), material(), 100, 120)
            .unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(32));
        let handles: Vec<_> = (0..32)
            .map(|_| {
                let store = store.clone();
                let barrier = barrier.clone();
                let request = ExchangeRuntimeActivationRequest {
                    code: issued.code.clone(),
                    code_verifier: verifier.clone(),
                };
                std::thread::spawn(move || {
                    barrier.wait();
                    store.consume(&request, 101).is_ok()
                })
            })
            .collect();
        let winners = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .filter(|won| *won)
            .count();
        assert_eq!(winners, 1);
    }

    #[test]
    fn durable_restart_preserves_pending_and_consumed_state() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("handoffs.log");
        let key = [10_u8; 32];
        let verifier = "i".repeat(64);
        let issued = {
            let store = DurableActivationHandoffStore::open(&path, key, "restart-key").unwrap();
            store
                .issue(&request(&verifier), material(), 100, 120)
                .unwrap()
        };
        let exchange = ExchangeRuntimeActivationRequest {
            code: issued.code,
            code_verifier: verifier,
        };
        {
            let store = DurableActivationHandoffStore::open(&path, key, "restart-key").unwrap();
            assert_eq!(store.consume(&exchange, 101).unwrap(), material());
        }
        let store = DurableActivationHandoffStore::open(&path, key, "restart-key").unwrap();
        assert!(store.consume(&exchange, 102).is_err());
    }

    #[test]
    fn durable_store_enforces_exactly_one_active_writer() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("handoffs.log");
        let first = DurableActivationHandoffStore::open(&path, [11_u8; 32], "writer-key").unwrap();
        assert!(DurableActivationHandoffStore::open(&path, [11_u8; 32], "writer-key").is_err());
        drop(first);
        assert!(DurableActivationHandoffStore::open(&path, [11_u8; 32], "writer-key").is_ok());
    }
}

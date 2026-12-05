use std::sync::{Mutex, OnceLock};

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};

static ACTIVATION_TRANSPORT_SIGNING_KEY: OnceLock<Mutex<Option<SigningKey>>> = OnceLock::new();

fn transport_signing_key() -> &'static Mutex<Option<SigningKey>> {
    ACTIVATION_TRANSPORT_SIGNING_KEY.get_or_init(|| Mutex::new(None))
}

/// Generate a new Ed25519 transport keypair. The private key remains in process memory.
pub fn generate_activation_transport_keypair_json() -> String {
    let bytes: [u8; 32] = rand::random();
    let signing_key = SigningKey::from_bytes(&bytes);
    let verifying_key = signing_key.verifying_key();

    if let Ok(mut storage) = transport_signing_key().lock() {
        *storage = Some(signing_key);
    }

    serde_json::json!({
        "publicKey": hex::encode(verifying_key.as_bytes())
    })
    .to_string()
}

/// Sign a payload using the stored activation transport private key.
pub fn sign_activation_envelope_json(payload: &str) -> String {
    let Ok(storage) = transport_signing_key().lock() else {
        return serde_json::json!({
            "error": "SIGNING_KEY_STORAGE_LOCK_FAILED",
            "message": "Signing key storage could not be locked."
        })
        .to_string();
    };

    let Some(signing_key) = storage.as_ref() else {
        return serde_json::json!({
            "error": "SIGNING_KEY_NOT_SET",
            "message": "No keypair generated yet. Call generate_transport_keypair() first."
        })
        .to_string();
    };

    let signature: Signature = signing_key.sign(payload.as_bytes());

    serde_json::json!({
        "signature": hex::encode(signature.to_bytes())
    })
    .to_string()
}

/// Verify a payload signature using the provided public key.
pub fn verify_activation_envelope_json(
    payload: &str,
    signature_hex: &str,
    public_key_hex: &str,
) -> String {
    let public_key_bytes = match hex::decode(public_key_hex) {
        Ok(bytes) => bytes,
        Err(_) => {
            return serde_json::json!({
                "error": "INVALID_PUBLIC_KEY_FORMAT",
                "message": "Public key must be hex-encoded 32 bytes"
            })
            .to_string();
        }
    };

    let public_key_array = match <[u8; 32]>::try_from(public_key_bytes) {
        Ok(value) => value,
        Err(_) => {
            return serde_json::json!({
                "error": "INVALID_PUBLIC_KEY_LENGTH",
                "message": "Public key must be exactly 32 bytes"
            })
            .to_string();
        }
    };

    let verifying_key = match VerifyingKey::from_bytes(&public_key_array) {
        Ok(value) => value,
        Err(_) => {
            return serde_json::json!({
                "error": "INVALID_PUBLIC_KEY",
                "message": "Failed to construct public key from bytes"
            })
            .to_string();
        }
    };

    let signature_bytes = match hex::decode(signature_hex) {
        Ok(bytes) => bytes,
        Err(_) => {
            return serde_json::json!({
                "error": "INVALID_SIGNATURE_FORMAT",
                "message": "Signature must be hex-encoded 64 bytes"
            })
            .to_string();
        }
    };

    let signature_array = match <[u8; 64]>::try_from(signature_bytes) {
        Ok(value) => value,
        Err(_) => {
            return serde_json::json!({
                "error": "INVALID_SIGNATURE_LENGTH",
                "message": "Signature must be exactly 64 bytes"
            })
            .to_string();
        }
    };

    let signature = Signature::from_bytes(&signature_array);
    match verifying_key.verify(payload.as_bytes(), &signature) {
        Ok(_) => serde_json::json!({
            "valid": true
        })
        .to_string(),
        Err(_) => serde_json::json!({
            "valid": false,
            "error": "SIGNATURE_VERIFICATION_FAILED",
            "message": "Signature does not match payload and public key"
        })
        .to_string(),
    }
}

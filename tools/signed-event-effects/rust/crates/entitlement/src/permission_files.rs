//! Canonical on-disk names of the local activation-permission files.
//!
//! These file names are the contract of the license handoff: the online
//! issuer (`check-license-online::protected_runtime_permission`) WRITES this
//! exact set, and the boot gate + local activation
//! (`bitfield-runner::license_gate` / `license_activation`) READ it. Both live
//! in different repos but depend on this one `entitlement` crate, so defining
//! the names here — once — makes the writer and reader provably agree.
//!
//! Non-negotiable invariant (SSOT / L063): there must be exactly one definition
//! of each name. A second copy in either consumer reintroduces silent-drift
//! risk (a rename on one side would break the other with no compile error),
//! which is precisely the failure this module eliminates. Consumers MUST
//! import these; they must not re-declare their own string literals.

/// The device's signed activation lease (JSON of `entitlement::lease::Lease`).
pub const PERMISSION_FILE: &str = "permission-for-this-device.json";
/// Detached signature over `PERMISSION_FILE`.
pub const PERMISSION_SIGNATURE_FILE: &str = "permission-for-this-device.sig";
/// The signed permission manifest bound to the lease.
pub const PERMISSION_MANIFEST_FILE: &str = "permission-manifest.json";
/// Detached signature over `PERMISSION_MANIFEST_FILE`.
pub const PERMISSION_MANIFEST_SIGNATURE_FILE: &str = "permission-manifest.sig";
/// The publisher public key (hex) the lease + manifest signatures verify against.
pub const PUBLISHER_KEY_FILE: &str = "publisher-key.hex";
/// The hash of this device's public key, binding the lease to this device.
pub const DEVICE_PUBLIC_KEY_HASH_FILE: &str = "device-public-key-hash.txt";
/// The high-water-mark revocation epoch floor (JSON) enforced at boot (SP3).
pub const LATEST_ACCEPTED_REVOCATION_EPOCH_FILE: &str = "latest-accepted-revocation-epoch.json";

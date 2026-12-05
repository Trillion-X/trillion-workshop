use crate::StorageError;
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const STORAGE_WRITER_OWNER_SCHEMA: &str = "bitfield.storage_writer_owner";
pub const STORAGE_WRITER_OWNER_REFUSAL_EVIDENCE_SCHEMA: &str =
    "bitfield.storage_writer_owner_refusal_evidence";

static NEXT_STORAGE_LOCK_GENERATION: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageWriterOwnerFile {
    pub schema: String,
    pub lock_path: String,
    pub process_id: u32,
    #[serde(default)]
    pub process_start_time: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_family_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_family_start_time: Option<u64>,
    #[serde(default)]
    pub storage_lock_generation: u64,
    pub created_milliseconds_since_epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StorageWriterOwnerRefusalReason {
    ExpectedOwnerInvalid,
    OwnerFileMissing,
    OwnerFileUnreadable,
    OwnerRecordChanged,
    ProcessIncarnationChanged,
    ProcessFamilyIncarnationChanged,
}

impl StorageWriterOwnerRefusalReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ExpectedOwnerInvalid => "expected-owner-invalid",
            Self::OwnerFileMissing => "owner-file-missing",
            Self::OwnerFileUnreadable => "owner-file-unreadable",
            Self::OwnerRecordChanged => "owner-record-changed",
            Self::ProcessIncarnationChanged => "process-incarnation-changed",
            Self::ProcessFamilyIncarnationChanged => "process-family-incarnation-changed",
        }
    }
}

/// Structured proof that a stale-owner effect was refused.
///
/// Callers persist this evidence before retiring stale recovery state. A refusal
/// is never permission to fall back to signaling a bare PID or process group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageWriterOwnerRefusalEvidence {
    pub schema: String,
    pub reason: StorageWriterOwnerRefusalReason,
    pub lock_path: String,
    pub expected_owner: StorageWriterOwnerFile,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_owner: Option<StorageWriterOwnerFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_process_start_time: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_process_family_start_time: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub observed_milliseconds_since_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageWriterOwnerRevalidation {
    Validated {
        current_owner: StorageWriterOwnerFile,
    },
    Refused(Box<StorageWriterOwnerRefusalEvidence>),
}

#[derive(Default)]
struct StorageWriterOwnerObservations {
    owner: Option<StorageWriterOwnerFile>,
    process_start_time: Option<u64>,
    process_family_start_time: Option<u64>,
    detail: Option<String>,
}

pub fn storage_writer_owner_file_path(lock_path: &Path) -> PathBuf {
    let mut path = lock_path.as_os_str().to_os_string();
    path.push(".writer-owner.json");
    PathBuf::from(path)
}

pub fn current_process_storage_writer_owner(
    lock_path: &Path,
) -> Result<StorageWriterOwnerFile, StorageError> {
    let process_id = std::process::id();
    // Missing birth information disables recovery signaling, not ordinary storage.
    let process_start_time = process_start_time(process_id).unwrap_or(0);
    let (process_family_id, process_family_start_time) = current_process_family_identity();
    let storage_lock_generation = NEXT_STORAGE_LOCK_GENERATION
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |generation| {
            generation.checked_add(1)
        })
        .map_err(|_| {
            StorageError::Corrupted("storage writer lock generation exhausted".to_string())
        })?;
    Ok(StorageWriterOwnerFile {
        schema: STORAGE_WRITER_OWNER_SCHEMA.to_string(),
        lock_path: lock_path.display().to_string(),
        process_id,
        process_start_time,
        process_family_id,
        process_family_start_time,
        storage_lock_generation,
        created_milliseconds_since_epoch: current_milliseconds_since_epoch(),
    })
}

pub fn write_current_process_storage_writer_owner_file(
    lock_path: &Path,
) -> Result<PathBuf, StorageError> {
    let owner = current_process_storage_writer_owner(lock_path)?;
    let owner_path = storage_writer_owner_file_path(lock_path);
    let mut bytes = serde_json::to_vec_pretty(&owner)
        .map_err(|error| StorageError::Corrupted(error.to_string()))?;
    bytes.push(b'\n');

    let temp_path = storage_writer_owner_temp_path(&owner_path);
    std::fs::write(&temp_path, bytes)
        .map_err(|error| StorageError::from_io_with_path(error, &temp_path))?;
    std::fs::rename(&temp_path, &owner_path)
        .map_err(|error| StorageError::from_io_with_path(error, &owner_path))?;
    Ok(owner_path)
}

pub fn read_storage_writer_owner_file(
    lock_path: &Path,
) -> Result<Option<StorageWriterOwnerFile>, StorageError> {
    let owner_path = storage_writer_owner_file_path(lock_path);
    let bytes = match std::fs::read(&owner_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StorageError::from_io_with_path(error, &owner_path)),
    };
    let owner: StorageWriterOwnerFile = serde_json::from_slice(&bytes)
        .map_err(|error| StorageError::Corrupted(error.to_string()))?;
    if owner.schema != STORAGE_WRITER_OWNER_SCHEMA {
        return Err(StorageError::Corrupted(format!(
            "storage writer owner schema mismatch: {}",
            owner.schema
        )));
    }
    Ok(Some(owner))
}

/// Re-read and validate the complete writer incarnation immediately before an effect.
///
/// Recovery callers invoke this separately before TERM and again before KILL. Only
/// [`StorageWriterOwnerRevalidation::Validated`] authorizes the next signal. Every
/// mismatch, missing/malformed sidecar, dead process, or recycled PID/PGID returns
/// structured refusal evidence; there is intentionally no bare-PID fallback.
pub fn revalidate_storage_writer_owner_file(
    lock_path: &Path,
    expected_owner: &StorageWriterOwnerFile,
) -> StorageWriterOwnerRevalidation {
    let expected_lock_path = lock_path.display().to_string();
    if expected_owner.schema != STORAGE_WRITER_OWNER_SCHEMA
        || expected_owner.lock_path != expected_lock_path
        || expected_owner.process_start_time == 0
        || expected_owner.storage_lock_generation == 0
        || expected_owner.process_family_id.is_some()
            != expected_owner.process_family_start_time.is_some()
    {
        return refused_revalidation(
            lock_path,
            expected_owner,
            StorageWriterOwnerRefusalReason::ExpectedOwnerInvalid,
            StorageWriterOwnerObservations::default(),
        );
    }

    let observed_owner = match read_storage_writer_owner_file(lock_path) {
        Ok(Some(owner)) => owner,
        Ok(None) => {
            return refused_revalidation(
                lock_path,
                expected_owner,
                StorageWriterOwnerRefusalReason::OwnerFileMissing,
                StorageWriterOwnerObservations::default(),
            )
        }
        Err(error) => {
            return refused_revalidation(
                lock_path,
                expected_owner,
                StorageWriterOwnerRefusalReason::OwnerFileUnreadable,
                StorageWriterOwnerObservations {
                    detail: Some(error.to_string()),
                    ..StorageWriterOwnerObservations::default()
                },
            )
        }
    };
    if observed_owner != *expected_owner {
        return refused_revalidation(
            lock_path,
            expected_owner,
            StorageWriterOwnerRefusalReason::OwnerRecordChanged,
            StorageWriterOwnerObservations {
                owner: Some(observed_owner),
                ..StorageWriterOwnerObservations::default()
            },
        );
    }

    let observed_process_start_time = process_start_time(expected_owner.process_id);
    if observed_process_start_time != Some(expected_owner.process_start_time) {
        return refused_revalidation(
            lock_path,
            expected_owner,
            StorageWriterOwnerRefusalReason::ProcessIncarnationChanged,
            StorageWriterOwnerObservations {
                owner: Some(observed_owner),
                process_start_time: observed_process_start_time,
                ..StorageWriterOwnerObservations::default()
            },
        );
    }

    let observed_process_family_start_time = expected_owner
        .process_family_id
        .and_then(|id| u32::try_from(id).ok())
        .and_then(process_start_time);
    #[cfg(unix)]
    let family_membership_matches = expected_owner.process_family_id.is_none_or(|expected| {
        libc::pid_t::try_from(expected_owner.process_id)
            .ok()
            .is_some_and(|pid| {
                // A process may have changed groups without changing its birth identity.
                i64::from(unsafe { libc::getpgid(pid) }) == expected
            })
    });
    #[cfg(not(unix))]
    let family_membership_matches = expected_owner.process_family_id.is_none();
    if !family_membership_matches
        || observed_process_family_start_time != expected_owner.process_family_start_time
    {
        return refused_revalidation(
            lock_path,
            expected_owner,
            StorageWriterOwnerRefusalReason::ProcessFamilyIncarnationChanged,
            StorageWriterOwnerObservations {
                owner: Some(observed_owner),
                process_start_time: observed_process_start_time,
                process_family_start_time: observed_process_family_start_time,
                detail: None,
            },
        );
    }

    StorageWriterOwnerRevalidation::Validated {
        current_owner: observed_owner,
    }
}

fn refused_revalidation(
    lock_path: &Path,
    expected_owner: &StorageWriterOwnerFile,
    reason: StorageWriterOwnerRefusalReason,
    observations: StorageWriterOwnerObservations,
) -> StorageWriterOwnerRevalidation {
    StorageWriterOwnerRevalidation::Refused(Box::new(StorageWriterOwnerRefusalEvidence {
        schema: STORAGE_WRITER_OWNER_REFUSAL_EVIDENCE_SCHEMA.to_string(),
        reason,
        lock_path: lock_path.display().to_string(),
        expected_owner: expected_owner.clone(),
        observed_owner: observations.owner,
        observed_process_start_time: observations.process_start_time,
        observed_process_family_start_time: observations.process_family_start_time,
        detail: observations.detail,
        observed_milliseconds_since_epoch: current_milliseconds_since_epoch(),
    }))
}

pub fn remove_storage_writer_owner_file(lock_path: &Path) -> Result<(), StorageError> {
    let owner_path = storage_writer_owner_file_path(lock_path);
    match std::fs::remove_file(&owner_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StorageError::from_io_with_path(error, &owner_path)),
    }
}

fn storage_writer_owner_temp_path(owner_path: &Path) -> PathBuf {
    let mut path: OsString = owner_path.as_os_str().to_os_string();
    path.push(format!(".{}.tmp", std::process::id()));
    PathBuf::from(path)
}

fn current_milliseconds_since_epoch() -> u64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    u64::try_from(millis).unwrap_or(u64::MAX)
}

#[cfg(unix)]
fn current_process_family_identity() -> (Option<i64>, Option<u64>) {
    let process_family_id = i64::from(unsafe { libc::getpgrp() });
    let process_family_start_time = u32::try_from(process_family_id)
        .ok()
        .and_then(process_start_time);
    match process_family_start_time {
        Some(start_time) => (Some(process_family_id), Some(start_time)),
        None => (None, None),
    }
}

#[cfg(not(unix))]
fn current_process_family_identity() -> (Option<i64>, Option<u64>) {
    (None, None)
}

/// Get the process birth token used to defeat PID and process-group reuse.
#[cfg(target_os = "macos")]
fn process_start_time(pid: u32) -> Option<u64> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let written = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut libc::proc_bsdinfo as *mut libc::c_void,
            size,
        )
    };
    if written == size {
        Some(
            info.pbi_start_tvsec
                .wrapping_mul(1_000_000)
                .wrapping_add(info.pbi_start_tvusec),
        )
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn process_start_time(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // `comm` is parenthesized and may itself contain spaces. Fields after its
    // final ')' begin at field 3 (`state`); starttime is field 22, index 19.
    let fields_after_comm = stat.rsplit_once(')')?.1.split_whitespace();
    fields_after_comm
        .skip(19)
        .next()
        .and_then(|field| field.parse::<u64>().ok())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process_start_time(_pid: u32) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write_owner(lock_path: &Path, owner: &StorageWriterOwnerFile) {
        let bytes = serde_json::to_vec_pretty(owner).expect("serialize owner fixture");
        std::fs::write(storage_writer_owner_file_path(lock_path), bytes)
            .expect("write owner fixture");
    }

    #[test]
    fn legacy_owner_is_readable_but_cannot_authorize_signals() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let owner = current_process_storage_writer_owner(&lock_path).unwrap();
        let mut legacy = serde_json::to_value(&owner).unwrap();
        for field in [
            "process_start_time",
            "process_family_start_time",
            "storage_lock_generation",
        ] {
            legacy.as_object_mut().unwrap().remove(field);
        }
        std::fs::write(
            storage_writer_owner_file_path(&lock_path),
            serde_json::to_vec(&legacy).unwrap(),
        )
        .unwrap();
        let parsed = read_storage_writer_owner_file(&lock_path).unwrap().unwrap();
        assert!(
            matches!(revalidate_storage_writer_owner_file(&lock_path, &parsed), StorageWriterOwnerRevalidation::Refused(evidence) if evidence.reason == StorageWriterOwnerRefusalReason::ExpectedOwnerInvalid)
        );
    }

    #[cfg(unix)]
    #[test]
    fn live_group_birth_does_not_authorize_a_nonmember() {
        use std::os::unix::process::CommandExt;
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let mut owner = current_process_storage_writer_owner(&lock_path).unwrap();
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        owner.process_family_id = Some(i64::from(child.id()));
        owner.process_family_start_time = process_start_time(child.id());
        write_owner(&lock_path, &owner);
        let result = revalidate_storage_writer_owner_file(&lock_path, &owner);
        let _ = child.kill();
        let _ = child.wait();
        assert!(owner.process_family_start_time.is_some());
        assert!(
            matches!(result, StorageWriterOwnerRevalidation::Refused(evidence) if evidence.reason == StorageWriterOwnerRefusalReason::ProcessFamilyIncarnationChanged)
        );
    }

    #[test]
    fn current_owner_is_incarnation_scoped_and_revalidates() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        write_current_process_storage_writer_owner_file(&lock_path).unwrap();
        let owner = read_storage_writer_owner_file(&lock_path)
            .unwrap()
            .expect("production writer publishes owner evidence");

        assert_eq!(owner.schema, STORAGE_WRITER_OWNER_SCHEMA);
        assert!(owner.process_start_time > 0);
        assert!(owner.storage_lock_generation > 0);
        assert_eq!(
            owner.process_family_id.is_some(),
            owner.process_family_start_time.is_some(),
            "a process group is signalable only when its birth is provable"
        );
        assert!(matches!(
            revalidate_storage_writer_owner_file(&lock_path, &owner),
            StorageWriterOwnerRevalidation::Validated { current_owner }
                if current_owner == owner
        ));
    }

    #[test]
    fn same_process_lock_reacquisition_advances_generation() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let first = current_process_storage_writer_owner(&lock_path).unwrap();
        let second = current_process_storage_writer_owner(&lock_path).unwrap();

        assert_eq!(first.process_id, second.process_id);
        assert_eq!(first.process_start_time, second.process_start_time);
        assert!(second.storage_lock_generation > first.storage_lock_generation);
    }

    #[test]
    fn replaced_lock_generation_is_refused_with_evidence() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let expected = current_process_storage_writer_owner(&lock_path).unwrap();
        let current = current_process_storage_writer_owner(&lock_path).unwrap();
        write_owner(&lock_path, &current);

        let StorageWriterOwnerRevalidation::Refused(evidence) =
            revalidate_storage_writer_owner_file(&lock_path, &expected)
        else {
            panic!("a successor lock generation must never validate stale evidence");
        };
        assert_eq!(
            evidence.reason,
            StorageWriterOwnerRefusalReason::OwnerRecordChanged
        );
        assert_eq!(evidence.expected_owner, expected);
        assert_eq!(evidence.observed_owner, Some(current));
    }

    #[test]
    fn recycled_process_id_is_refused_even_when_owner_bytes_match() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let mut forged = current_process_storage_writer_owner(&lock_path).unwrap();
        forged.process_start_time = forged.process_start_time.saturating_add(1);
        write_owner(&lock_path, &forged);

        let StorageWriterOwnerRevalidation::Refused(evidence) =
            revalidate_storage_writer_owner_file(&lock_path, &forged)
        else {
            panic!("a recycled PID must never validate by integer PID alone");
        };
        assert_eq!(
            evidence.reason,
            StorageWriterOwnerRefusalReason::ProcessIncarnationChanged
        );
        assert_ne!(
            evidence.observed_process_start_time,
            Some(forged.process_start_time)
        );
    }

    #[test]
    fn recycled_process_group_is_refused_even_when_owner_bytes_match() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let mut forged = current_process_storage_writer_owner(&lock_path).unwrap();
        let Some(process_family_start_time) = forged.process_family_start_time else {
            // Some valid Unix process groups outlive their original leader. Such
            // groups are deliberately omitted from the signalable owner tuple.
            return;
        };
        forged.process_family_start_time = Some(process_family_start_time.saturating_add(1));
        write_owner(&lock_path, &forged);

        let StorageWriterOwnerRevalidation::Refused(evidence) =
            revalidate_storage_writer_owner_file(&lock_path, &forged)
        else {
            panic!("a recycled process group must never validate by PGID alone");
        };
        assert_eq!(
            evidence.reason,
            StorageWriterOwnerRefusalReason::ProcessFamilyIncarnationChanged
        );
        assert_ne!(
            evidence.observed_process_family_start_time,
            forged.process_family_start_time
        );
    }

    #[test]
    fn missing_or_unreadable_owner_file_is_a_structured_refusal() {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("writer.lock");
        let expected = current_process_storage_writer_owner(&lock_path).unwrap();

        let StorageWriterOwnerRevalidation::Refused(missing) =
            revalidate_storage_writer_owner_file(&lock_path, &expected)
        else {
            panic!("missing evidence must refuse signaling");
        };
        assert_eq!(
            missing.reason,
            StorageWriterOwnerRefusalReason::OwnerFileMissing
        );

        std::fs::write(storage_writer_owner_file_path(&lock_path), b"not-json").unwrap();
        let StorageWriterOwnerRevalidation::Refused(unreadable) =
            revalidate_storage_writer_owner_file(&lock_path, &expected)
        else {
            panic!("malformed evidence must refuse signaling");
        };
        assert_eq!(
            unreadable.reason,
            StorageWriterOwnerRefusalReason::OwnerFileUnreadable
        );
        assert!(unreadable.detail.is_some());
    }
}

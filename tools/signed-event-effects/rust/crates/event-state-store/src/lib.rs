use std::collections::BTreeMap;
use std::io::Cursor;
use std::marker::PhantomData;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use bitfield_crypto::Multihash;
use mmap_log::{CrcRecoveryPolicy, MmapLog, MmapLogConfig, MmapLogError};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

pub const DEFAULT_INITIAL_CAPACITY: u64 = 1024 * 1024;
pub const DEFAULT_GROW_INCREMENT: u64 = 1024 * 1024;
pub const DEFAULT_SLAB_SIZE: u64 = 4096;
pub const DEFAULT_CACHED_EXTENT_MULTIPLIER: u64 = 1;
pub const DEFAULT_CHECKPOINT_EVERY_EVENTS: u64 = 1024;
pub const DEFAULT_CHECKPOINT_CHUNK_BYTES: usize = 256 * 1024;

const RECORD_SCHEMA_VERSION: u16 = 1;

#[derive(Debug, Clone)]
pub struct EventStateStoreConfig {
    pub path: PathBuf,
    pub namespace: String,
    pub initial_capacity: u64,
    pub grow_increment: u64,
    pub slab_size: u64,
    pub cached_extent_multiplier: u64,
    pub checkpoint_every_events: Option<u64>,
    pub checkpoint_chunk_bytes: usize,
    pub sync_after_append: bool,
}

impl EventStateStoreConfig {
    pub fn new(path: impl Into<PathBuf>, namespace: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            namespace: namespace.into(),
            initial_capacity: DEFAULT_INITIAL_CAPACITY,
            grow_increment: DEFAULT_GROW_INCREMENT,
            slab_size: DEFAULT_SLAB_SIZE,
            cached_extent_multiplier: DEFAULT_CACHED_EXTENT_MULTIPLIER,
            checkpoint_every_events: Some(DEFAULT_CHECKPOINT_EVERY_EVENTS),
            checkpoint_chunk_bytes: DEFAULT_CHECKPOINT_CHUNK_BYTES,
            sync_after_append: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreAppendReceipt {
    pub event_count_after_append: u64,
    pub event_id: String,
}

pub trait EventProjector<E>: Send + Sync + 'static
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
{
    type State: Default + Clone + Serialize + DeserializeOwned + Send + Sync + 'static;

    fn event_id<'a>(&self, event: &'a E) -> &'a str;

    fn event_hash(&self, event: &E) -> Result<String, EventStateStoreError>;

    fn validate(&self, _state: &Self::State, _event: &E) -> Result<(), String> {
        Ok(())
    }

    fn apply(&self, state: &mut Self::State, event: E);
}

pub struct EventStateStore<E, P>
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    log: MmapLog,
    config: EventStateStoreConfig,
    projector: P,
    state: Mutex<AcceptedState<P::State>>,
    _event: PhantomData<E>,
}

impl<E, P> EventStateStore<E, P>
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    pub fn open(config: EventStateStoreConfig, projector: P) -> Result<Self, EventStateStoreError> {
        validate_config(&config)?;
        ensure_parent_dir(&config.path)?;
        let log = MmapLog::open(MmapLogConfig {
            path: config.path.clone(),
            initial_capacity: config.initial_capacity,
            grow_increment: config.grow_increment,
            slab_size: config.slab_size,
            cached_extent_multiplier: config.cached_extent_multiplier,
            crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
        })?;
        let state = recover_state::<E, P>(&log, &config.namespace, &projector)?;
        Ok(Self {
            log,
            config,
            projector,
            state: Mutex::new(state),
            _event: PhantomData,
        })
    }

    pub fn append(&self, event: E) -> Result<StoreAppendReceipt, EventStateStoreError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| EventStateStoreError::PoisonedLock)?;
        append_into_state(&self.log, &self.config, &self.projector, &mut state, event)
    }

    pub fn with_state<T>(&self, f: impl FnOnce(&P::State) -> T) -> Result<T, EventStateStoreError> {
        let state = self
            .state
            .lock()
            .map_err(|_| EventStateStoreError::PoisonedLock)?;
        Ok(f(&state.projection))
    }

    pub fn checkpoint(&self) -> Result<(), EventStateStoreError> {
        let state = self
            .state
            .lock()
            .map_err(|_| EventStateStoreError::PoisonedLock)?;
        write_checkpoint(&self.log, &self.config, &state)
    }
}

pub struct InMemoryEventStateStore<E, P>
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    namespace: String,
    projector: P,
    state: Mutex<AcceptedState<P::State>>,
    _event: PhantomData<E>,
}

impl<E, P> InMemoryEventStateStore<E, P>
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    pub fn new(namespace: impl AsRef<str>, projector: P) -> Self {
        let namespace = namespace.as_ref().to_string();
        Self {
            state: Mutex::new(AcceptedState::empty(&namespace)),
            namespace,
            projector,
            _event: PhantomData,
        }
    }

    pub fn append(&self, event: E) -> Result<StoreAppendReceipt, EventStateStoreError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| EventStateStoreError::PoisonedLock)?;
        let event_id = self.projector.event_id(&event);
        validate_event_id(event_id)?;
        let event_hash = self.projector.event_hash(&event)?;
        validate_event_hash(&event_hash)?;
        if let Some(existing) = state.event_index.get(event_id) {
            if existing.event_hash == event_hash {
                return Ok(existing.receipt.clone());
            }
            return Err(EventStateStoreError::ConflictingEventMaterial {
                event_id: event_id.to_string(),
            });
        }

        self.projector
            .validate(&state.projection, &event)
            .map_err(EventStateStoreError::ProjectionRejected)?;

        let receipt = StoreAppendReceipt {
            event_count_after_append: state.event_count + 1,
            event_id: event_id.to_string(),
        };
        let prefix_hash_after =
            extend_prefix_hash(&self.namespace, &state.prefix_hash, &event_hash);
        accept_projected_event(
            &mut state,
            &self.projector,
            event,
            receipt.clone(),
            event_hash,
            prefix_hash_after,
        );
        Ok(receipt)
    }

    pub fn with_state<T>(&self, f: impl FnOnce(&P::State) -> T) -> Result<T, EventStateStoreError> {
        let state = self
            .state
            .lock()
            .map_err(|_| EventStateStoreError::PoisonedLock)?;
        Ok(f(&state.projection))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EventStateStoreError {
    #[error("invalid config: {0}")]
    InvalidConfig(&'static str),

    #[error("mmap log: {0}")]
    MmapLog(#[from] MmapLogError),

    #[error("record serialization failed: {0}")]
    Serialize(String),

    #[error("record deserialization failed at offset {offset}: {reason}")]
    Deserialize { offset: u64, reason: String },

    #[error("event id must not be empty")]
    EmptyEventId,

    #[error("event hash must not be empty")]
    EmptyEventHash,

    #[error("event id {event_id} already exists with different event material")]
    ConflictingEventMaterial { event_id: String },

    #[error("projection rejected event: {0}")]
    ProjectionRejected(String),

    #[error("log gap: expected event sequence {expected}, found {found}")]
    EventSequenceGap { expected: u64, found: u64 },

    #[error("checkpoint gap: expected checkpoint event count {expected}, found {found}")]
    CheckpointGap { expected: u64, found: u64 },

    #[error("prefix hash mismatch at event sequence {sequence}")]
    PrefixHashMismatch { sequence: u64 },

    #[error("duplicate physical event id {event_id}")]
    DuplicatePhysicalEventId { event_id: String },

    #[error("checkpoint event index disagrees with accepted event history")]
    CheckpointIndexMismatch,

    #[error("checkpoint chunk conflict for checkpoint {checkpoint_id} chunk {chunk_index}")]
    CheckpointChunkConflict {
        checkpoint_id: String,
        chunk_index: u32,
    },

    #[error("checkpoint {checkpoint_id} missing chunk {chunk_index}")]
    MissingCheckpointChunk {
        checkpoint_id: String,
        chunk_index: u32,
    },

    #[error("checkpoint payload hash mismatch for checkpoint {checkpoint_id}")]
    CheckpointPayloadHashMismatch { checkpoint_id: String },

    #[error("checkpoint id mismatch for checkpoint {checkpoint_id}")]
    CheckpointIdMismatch { checkpoint_id: String },

    #[error("lock poisoned")]
    PoisonedLock,

    #[error("failed to create log parent directory {path}: {reason}")]
    ParentDirectoryCreateFailed { path: String, reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AcceptedState<S> {
    event_count: u64,
    prefix_hash: String,
    event_index: BTreeMap<String, IndexedAcceptedEvent>,
    projection: S,
}

impl<S> AcceptedState<S>
where
    S: Default,
{
    fn empty(namespace: &str) -> Self {
        Self {
            event_count: 0,
            prefix_hash: empty_prefix_hash(namespace),
            event_index: BTreeMap::new(),
            projection: S::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct IndexedAcceptedEvent {
    receipt: StoreAppendReceipt,
    event_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(bound(serialize = "E: Serialize", deserialize = "E: DeserializeOwned"))]
enum StoredRecord<E> {
    Event(EventRecord<E>),
    CheckpointChunk(CheckpointChunkRecord),
    CheckpointCommit(CheckpointCommitRecord),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(bound(serialize = "E: Serialize", deserialize = "E: DeserializeOwned"))]
struct EventRecord<E> {
    schema_version: u16,
    sequence: u64,
    event_id: String,
    event_hash: String,
    prefix_hash_after: String,
    event: E,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(bound(serialize = "S: Serialize", deserialize = "S: DeserializeOwned"))]
struct CheckpointPayload<S> {
    schema_version: u16,
    event_count: u64,
    prefix_hash: String,
    event_index: BTreeMap<String, IndexedAcceptedEvent>,
    projection: S,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CheckpointChunkRecord {
    schema_version: u16,
    checkpoint_id: String,
    event_count: u64,
    prefix_hash: String,
    payload_hash: String,
    chunk_index: u32,
    chunk_count: u32,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CheckpointCommitRecord {
    schema_version: u16,
    checkpoint_id: String,
    event_count: u64,
    prefix_hash: String,
    payload_hash: String,
    chunk_count: u32,
}

fn validate_config(config: &EventStateStoreConfig) -> Result<(), EventStateStoreError> {
    if config.namespace.trim().is_empty() {
        return Err(EventStateStoreError::InvalidConfig(
            "namespace must not be empty",
        ));
    }
    if matches!(config.checkpoint_every_events, Some(0)) {
        return Err(EventStateStoreError::InvalidConfig(
            "checkpoint_every_events must be > 0 when set",
        ));
    }
    if config.checkpoint_chunk_bytes == 0 {
        return Err(EventStateStoreError::InvalidConfig(
            "checkpoint_chunk_bytes must be > 0",
        ));
    }
    Ok(())
}

fn ensure_parent_dir(path: &Path) -> Result<(), EventStateStoreError> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if parent.as_os_str().is_empty() {
        return Ok(());
    }
    std::fs::create_dir_all(parent).map_err(|error| {
        EventStateStoreError::ParentDirectoryCreateFailed {
            path: parent.display().to_string(),
            reason: error.to_string(),
        }
    })
}

fn append_into_state<E, P>(
    log: &MmapLog,
    config: &EventStateStoreConfig,
    projector: &P,
    state: &mut AcceptedState<P::State>,
    event: E,
) -> Result<StoreAppendReceipt, EventStateStoreError>
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    let event_id = projector.event_id(&event);
    validate_event_id(event_id)?;
    let event_hash = projector.event_hash(&event)?;
    validate_event_hash(&event_hash)?;
    if let Some(existing) = state.event_index.get(event_id) {
        if existing.event_hash == event_hash {
            return Ok(existing.receipt.clone());
        }
        return Err(EventStateStoreError::ConflictingEventMaterial {
            event_id: event_id.to_string(),
        });
    }

    projector
        .validate(&state.projection, &event)
        .map_err(EventStateStoreError::ProjectionRejected)?;

    let sequence = state.event_count + 1;
    let prefix_hash_after = extend_prefix_hash(&config.namespace, &state.prefix_hash, &event_hash);
    let receipt = StoreAppendReceipt {
        event_count_after_append: sequence,
        event_id: event_id.to_string(),
    };
    let record = EventRecord {
        schema_version: RECORD_SCHEMA_VERSION,
        sequence,
        event_id: event_id.to_string(),
        event_hash: event_hash.clone(),
        prefix_hash_after: prefix_hash_after.clone(),
        event: event.clone(),
    };
    append_record(log, config, &StoredRecord::Event(record))?;
    accept_projected_event(
        state,
        projector,
        event,
        receipt.clone(),
        event_hash,
        prefix_hash_after,
    );

    if should_checkpoint(config, state.event_count) {
        write_checkpoint(log, config, state)?;
    }

    Ok(receipt)
}

fn accept_projected_event<E, P>(
    state: &mut AcceptedState<P::State>,
    projector: &P,
    event: E,
    receipt: StoreAppendReceipt,
    event_hash: String,
    prefix_hash_after: String,
) where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    state.event_count += 1;
    state.prefix_hash = prefix_hash_after;
    state.event_index.insert(
        receipt.event_id.clone(),
        IndexedAcceptedEvent {
            receipt,
            event_hash,
        },
    );
    projector.apply(&mut state.projection, event);
}

fn should_checkpoint(config: &EventStateStoreConfig, event_count: u64) -> bool {
    config
        .checkpoint_every_events
        .map(|every| event_count.is_multiple_of(every))
        .unwrap_or(false)
}

fn write_checkpoint<S>(
    log: &MmapLog,
    config: &EventStateStoreConfig,
    state: &AcceptedState<S>,
) -> Result<(), EventStateStoreError>
where
    S: Default + Clone + Serialize + DeserializeOwned + Send + Sync + 'static,
{
    let payload = CheckpointPayload {
        schema_version: RECORD_SCHEMA_VERSION,
        event_count: state.event_count,
        prefix_hash: state.prefix_hash.clone(),
        event_index: state.event_index.clone(),
        projection: state.projection.clone(),
    };
    let mut payload_bytes = Vec::new();
    ciborium::ser::into_writer(&payload, &mut payload_bytes)
        .map_err(|e| EventStateStoreError::Serialize(e.to_string()))?;
    let payload_hash = Multihash::hash(&payload_bytes).to_code_hex();
    let checkpoint_id = checkpoint_id_for(
        &config.namespace,
        state.event_count,
        &state.prefix_hash,
        &payload_hash,
    );
    let chunk_count = payload_bytes
        .len()
        .max(1)
        .div_ceil(config.checkpoint_chunk_bytes) as u32;
    if payload_bytes.is_empty() {
        append_record(
            log,
            config,
            &StoredRecord::<()>::CheckpointChunk(CheckpointChunkRecord {
                schema_version: RECORD_SCHEMA_VERSION,
                checkpoint_id: checkpoint_id.clone(),
                event_count: state.event_count,
                prefix_hash: state.prefix_hash.clone(),
                payload_hash: payload_hash.clone(),
                chunk_index: 0,
                chunk_count,
                bytes: Vec::new(),
            }),
        )?;
    } else {
        for (index, chunk) in payload_bytes
            .chunks(config.checkpoint_chunk_bytes)
            .enumerate()
        {
            append_record(
                log,
                config,
                &StoredRecord::<()>::CheckpointChunk(CheckpointChunkRecord {
                    schema_version: RECORD_SCHEMA_VERSION,
                    checkpoint_id: checkpoint_id.clone(),
                    event_count: state.event_count,
                    prefix_hash: state.prefix_hash.clone(),
                    payload_hash: payload_hash.clone(),
                    chunk_index: index as u32,
                    chunk_count,
                    bytes: chunk.to_vec(),
                }),
            )?;
        }
    }
    append_record(
        log,
        config,
        &StoredRecord::<()>::CheckpointCommit(CheckpointCommitRecord {
            schema_version: RECORD_SCHEMA_VERSION,
            checkpoint_id,
            event_count: state.event_count,
            prefix_hash: state.prefix_hash.clone(),
            payload_hash,
            chunk_count,
        }),
    )
}

fn append_record<E>(
    log: &MmapLog,
    config: &EventStateStoreConfig,
    record: &StoredRecord<E>,
) -> Result<(), EventStateStoreError>
where
    E: Serialize,
{
    let mut bytes = Vec::new();
    ciborium::ser::into_writer(record, &mut bytes)
        .map_err(|e| EventStateStoreError::Serialize(e.to_string()))?;
    let mut writer = log.writer_one_shot();
    writer.append(&bytes)?;
    if config.sync_after_append {
        log.fsync()?;
    }
    Ok(())
}

fn recover_state<E, P>(
    log: &MmapLog,
    namespace: &str,
    projector: &P,
) -> Result<AcceptedState<P::State>, EventStateStoreError>
where
    E: Serialize + DeserializeOwned + Clone + Send + Sync + 'static,
    P: EventProjector<E>,
{
    let mut scanned = AcceptedState::<()>::empty(namespace);
    let mut latest_checkpoint: Option<CheckpointPayload<P::State>> = None;
    let mut pending_checkpoints = BTreeMap::new();
    let mut events_after_checkpoint = Vec::new();

    for item in log.checked_iter_since(0) {
        let (offset, bytes) = item?;
        let record: StoredRecord<E> =
            ciborium::de::from_reader(Cursor::new(bytes)).map_err(|e| {
                EventStateStoreError::Deserialize {
                    offset,
                    reason: e.to_string(),
                }
            })?;
        match record {
            StoredRecord::Event(record) => {
                validate_event_record(namespace, &scanned, &record)?;
                if scanned.event_index.contains_key(&record.event_id) {
                    return Err(EventStateStoreError::DuplicatePhysicalEventId {
                        event_id: record.event_id,
                    });
                }
                let receipt = StoreAppendReceipt {
                    event_count_after_append: record.sequence,
                    event_id: record.event_id.clone(),
                };
                scanned.event_count = record.sequence;
                scanned.prefix_hash = record.prefix_hash_after.clone();
                scanned.event_index.insert(
                    record.event_id.clone(),
                    IndexedAcceptedEvent {
                        receipt,
                        event_hash: record.event_hash.clone(),
                    },
                );
                events_after_checkpoint.push(record);
            }
            StoredRecord::CheckpointChunk(record) => {
                accept_checkpoint_chunk(&mut pending_checkpoints, namespace, &scanned, record)?;
            }
            StoredRecord::CheckpointCommit(record) => {
                let checkpoint = commit_checkpoint::<P::State>(
                    &mut pending_checkpoints,
                    namespace,
                    &scanned,
                    record,
                )?;
                events_after_checkpoint.clear();
                latest_checkpoint = Some(checkpoint);
            }
        }
    }

    let mut state = match latest_checkpoint {
        Some(checkpoint) => AcceptedState {
            event_count: checkpoint.event_count,
            prefix_hash: checkpoint.prefix_hash,
            event_index: checkpoint.event_index,
            projection: checkpoint.projection,
        },
        None => AcceptedState::empty(namespace),
    };

    for record in events_after_checkpoint {
        let receipt = StoreAppendReceipt {
            event_count_after_append: record.sequence,
            event_id: record.event_id.clone(),
        };
        accept_projected_event(
            &mut state,
            projector,
            record.event,
            receipt,
            record.event_hash,
            record.prefix_hash_after,
        );
    }
    Ok(state)
}

fn validate_event_record<E>(
    namespace: &str,
    state: &AcceptedState<()>,
    record: &EventRecord<E>,
) -> Result<(), EventStateStoreError> {
    if record.schema_version != RECORD_SCHEMA_VERSION {
        return Err(EventStateStoreError::Deserialize {
            offset: 0,
            reason: format!("unsupported event record schema {}", record.schema_version),
        });
    }
    validate_event_id(&record.event_id)?;
    validate_event_hash(&record.event_hash)?;
    let expected_sequence = state.event_count + 1;
    if record.sequence != expected_sequence {
        return Err(EventStateStoreError::EventSequenceGap {
            expected: expected_sequence,
            found: record.sequence,
        });
    }
    let expected_prefix = extend_prefix_hash(namespace, &state.prefix_hash, &record.event_hash);
    if record.prefix_hash_after != expected_prefix {
        return Err(EventStateStoreError::PrefixHashMismatch {
            sequence: record.sequence,
        });
    }
    Ok(())
}

fn validate_checkpoint_record<S>(
    scanned: &AcceptedState<()>,
    checkpoint: &CheckpointPayload<S>,
) -> Result<(), EventStateStoreError> {
    if checkpoint.schema_version != RECORD_SCHEMA_VERSION {
        return Err(EventStateStoreError::Deserialize {
            offset: 0,
            reason: format!(
                "unsupported checkpoint record schema {}",
                checkpoint.schema_version
            ),
        });
    }
    if checkpoint.event_count != scanned.event_count {
        return Err(EventStateStoreError::CheckpointGap {
            expected: scanned.event_count,
            found: checkpoint.event_count,
        });
    }
    if checkpoint.prefix_hash != scanned.prefix_hash
        || checkpoint.event_index != scanned.event_index
    {
        return Err(EventStateStoreError::CheckpointIndexMismatch);
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct PendingCheckpoint {
    event_count: u64,
    prefix_hash: String,
    payload_hash: String,
    chunk_count: u32,
    chunks: BTreeMap<u32, Vec<u8>>,
}

fn accept_checkpoint_chunk(
    pending_checkpoints: &mut BTreeMap<String, PendingCheckpoint>,
    namespace: &str,
    scanned: &AcceptedState<()>,
    record: CheckpointChunkRecord,
) -> Result<(), EventStateStoreError> {
    validate_checkpoint_chunk_record(namespace, scanned, &record)?;
    let pending = pending_checkpoints
        .entry(record.checkpoint_id.clone())
        .or_insert_with(|| PendingCheckpoint {
            event_count: record.event_count,
            prefix_hash: record.prefix_hash.clone(),
            payload_hash: record.payload_hash.clone(),
            chunk_count: record.chunk_count,
            chunks: BTreeMap::new(),
        });
    if pending.event_count != record.event_count
        || pending.prefix_hash != record.prefix_hash
        || pending.payload_hash != record.payload_hash
        || pending.chunk_count != record.chunk_count
    {
        return Err(EventStateStoreError::CheckpointChunkConflict {
            checkpoint_id: record.checkpoint_id,
            chunk_index: record.chunk_index,
        });
    }
    if let Some(existing) = pending.chunks.get(&record.chunk_index) {
        if existing != &record.bytes {
            return Err(EventStateStoreError::CheckpointChunkConflict {
                checkpoint_id: record.checkpoint_id,
                chunk_index: record.chunk_index,
            });
        }
        return Ok(());
    }
    pending.chunks.insert(record.chunk_index, record.bytes);
    Ok(())
}

fn commit_checkpoint<S>(
    pending_checkpoints: &mut BTreeMap<String, PendingCheckpoint>,
    namespace: &str,
    scanned: &AcceptedState<()>,
    record: CheckpointCommitRecord,
) -> Result<CheckpointPayload<S>, EventStateStoreError>
where
    S: Default + Clone + Serialize + DeserializeOwned + Send + Sync + 'static,
{
    validate_checkpoint_commit_record(namespace, scanned, &record)?;
    let pending = pending_checkpoints
        .remove(&record.checkpoint_id)
        .ok_or_else(|| EventStateStoreError::MissingCheckpointChunk {
            checkpoint_id: record.checkpoint_id.clone(),
            chunk_index: 0,
        })?;
    if pending.event_count != record.event_count
        || pending.prefix_hash != record.prefix_hash
        || pending.payload_hash != record.payload_hash
        || pending.chunk_count != record.chunk_count
    {
        return Err(EventStateStoreError::CheckpointPayloadHashMismatch {
            checkpoint_id: record.checkpoint_id,
        });
    }

    let mut payload_bytes = Vec::new();
    for chunk_index in 0..record.chunk_count {
        let chunk = pending.chunks.get(&chunk_index).ok_or_else(|| {
            EventStateStoreError::MissingCheckpointChunk {
                checkpoint_id: record.checkpoint_id.clone(),
                chunk_index,
            }
        })?;
        payload_bytes.extend_from_slice(chunk);
    }
    let payload_hash = Multihash::hash(&payload_bytes).to_code_hex();
    if payload_hash != record.payload_hash {
        return Err(EventStateStoreError::CheckpointPayloadHashMismatch {
            checkpoint_id: record.checkpoint_id,
        });
    }
    let payload: CheckpointPayload<S> = ciborium::de::from_reader(Cursor::new(payload_bytes))
        .map_err(|e| EventStateStoreError::Deserialize {
            offset: 0,
            reason: e.to_string(),
        })?;
    validate_checkpoint_record(scanned, &payload)?;
    Ok(payload)
}

fn validate_checkpoint_chunk_record(
    namespace: &str,
    scanned: &AcceptedState<()>,
    record: &CheckpointChunkRecord,
) -> Result<(), EventStateStoreError> {
    validate_checkpoint_record_metadata(
        scanned,
        record.schema_version,
        record.event_count,
        &record.prefix_hash,
        &record.payload_hash,
        record.chunk_count,
    )?;
    validate_checkpoint_id(
        namespace,
        record.event_count,
        &record.prefix_hash,
        &record.payload_hash,
        &record.checkpoint_id,
    )?;
    if record.checkpoint_id.trim().is_empty() {
        return Err(EventStateStoreError::CheckpointPayloadHashMismatch {
            checkpoint_id: record.checkpoint_id.clone(),
        });
    }
    if record.chunk_index >= record.chunk_count {
        return Err(EventStateStoreError::MissingCheckpointChunk {
            checkpoint_id: record.checkpoint_id.clone(),
            chunk_index: record.chunk_index,
        });
    }
    Ok(())
}

fn validate_checkpoint_commit_record(
    namespace: &str,
    scanned: &AcceptedState<()>,
    record: &CheckpointCommitRecord,
) -> Result<(), EventStateStoreError> {
    validate_checkpoint_record_metadata(
        scanned,
        record.schema_version,
        record.event_count,
        &record.prefix_hash,
        &record.payload_hash,
        record.chunk_count,
    )?;
    validate_checkpoint_id(
        namespace,
        record.event_count,
        &record.prefix_hash,
        &record.payload_hash,
        &record.checkpoint_id,
    )?;
    if record.checkpoint_id.trim().is_empty() {
        return Err(EventStateStoreError::CheckpointPayloadHashMismatch {
            checkpoint_id: record.checkpoint_id.clone(),
        });
    }
    Ok(())
}

fn validate_checkpoint_id(
    namespace: &str,
    event_count: u64,
    prefix_hash: &str,
    payload_hash: &str,
    checkpoint_id: &str,
) -> Result<(), EventStateStoreError> {
    if checkpoint_id != checkpoint_id_for(namespace, event_count, prefix_hash, payload_hash) {
        return Err(EventStateStoreError::CheckpointIdMismatch {
            checkpoint_id: checkpoint_id.to_string(),
        });
    }
    Ok(())
}

fn validate_checkpoint_record_metadata(
    scanned: &AcceptedState<()>,
    schema_version: u16,
    event_count: u64,
    prefix_hash: &str,
    payload_hash: &str,
    chunk_count: u32,
) -> Result<(), EventStateStoreError> {
    if schema_version != RECORD_SCHEMA_VERSION {
        return Err(EventStateStoreError::Deserialize {
            offset: 0,
            reason: format!("unsupported checkpoint record schema {schema_version}"),
        });
    }
    if event_count != scanned.event_count {
        return Err(EventStateStoreError::CheckpointGap {
            expected: scanned.event_count,
            found: event_count,
        });
    }
    if prefix_hash != scanned.prefix_hash {
        return Err(EventStateStoreError::CheckpointIndexMismatch);
    }
    if payload_hash.trim().is_empty() || chunk_count == 0 {
        return Err(EventStateStoreError::CheckpointIndexMismatch);
    }
    Ok(())
}

fn validate_event_id(event_id: &str) -> Result<(), EventStateStoreError> {
    if event_id.trim().is_empty() {
        return Err(EventStateStoreError::EmptyEventId);
    }
    Ok(())
}

fn validate_event_hash(event_hash: &str) -> Result<(), EventStateStoreError> {
    if event_hash.trim().is_empty() {
        return Err(EventStateStoreError::EmptyEventHash);
    }
    Ok(())
}

fn empty_prefix_hash(namespace: &str) -> String {
    let mut bytes = b"event-state-store.prefix.v1\0".to_vec();
    bytes.extend_from_slice(namespace.as_bytes());
    Multihash::hash(&bytes).to_code_hex()
}

fn extend_prefix_hash(namespace: &str, previous: &str, event_hash: &str) -> String {
    let mut bytes = b"event-state-store.prefix.v1\0".to_vec();
    bytes.extend_from_slice(namespace.as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(previous.as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(event_hash.as_bytes());
    Multihash::hash(&bytes).to_code_hex()
}

fn checkpoint_id_for(
    namespace: &str,
    event_count: u64,
    prefix_hash: &str,
    payload_hash: &str,
) -> String {
    let mut bytes = b"event-state-store.checkpoint.v1\0".to_vec();
    bytes.extend_from_slice(namespace.as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(&event_count.to_le_bytes());
    bytes.push(0);
    bytes.extend_from_slice(prefix_hash.as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(payload_hash.as_bytes());
    Multihash::hash(&bytes).to_code_hex()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone, Serialize, Deserialize)]
    struct CountEvent {
        event_id: String,
        amount: u64,
    }

    #[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
    struct CountState {
        total: u64,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    struct LargeEvent {
        event_id: String,
        bytes: Vec<u8>,
    }

    #[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
    struct LargeState {
        accepted: Vec<Vec<u8>>,
    }

    struct CountProjector;

    impl EventProjector<CountEvent> for CountProjector {
        type State = CountState;

        fn event_id<'a>(&self, event: &'a CountEvent) -> &'a str {
            &event.event_id
        }

        fn event_hash(&self, event: &CountEvent) -> Result<String, EventStateStoreError> {
            bincode::serialize(event)
                .map(|bytes| Multihash::hash(&bytes).to_code_hex())
                .map_err(|e| EventStateStoreError::Serialize(e.to_string()))
        }

        fn apply(&self, state: &mut Self::State, event: CountEvent) {
            state.total += event.amount;
        }
    }

    struct LargeProjector;

    impl EventProjector<LargeEvent> for LargeProjector {
        type State = LargeState;

        fn event_id<'a>(&self, event: &'a LargeEvent) -> &'a str {
            &event.event_id
        }

        fn event_hash(&self, event: &LargeEvent) -> Result<String, EventStateStoreError> {
            bincode::serialize(event)
                .map(|bytes| Multihash::hash(&bytes).to_code_hex())
                .map_err(|e| EventStateStoreError::Serialize(e.to_string()))
        }

        fn apply(&self, state: &mut Self::State, event: LargeEvent) {
            state.accepted.push(event.bytes);
        }
    }

    fn config(path: PathBuf) -> EventStateStoreConfig {
        let mut config = EventStateStoreConfig::new(path, "event-state-store.test");
        config.checkpoint_every_events = Some(2);
        config.sync_after_append = true;
        config
    }

    #[test]
    fn duplicate_same_event_returns_same_receipt_without_double_projection() {
        let store = InMemoryEventStateStore::new("event-state-store.test", CountProjector);

        let first = store
            .append(CountEvent {
                event_id: "event-a".to_string(),
                amount: 3,
            })
            .unwrap();
        let second = store
            .append(CountEvent {
                event_id: "event-a".to_string(),
                amount: 3,
            })
            .unwrap();

        assert_eq!(first, second);
        assert_eq!(store.with_state(|state| state.total).unwrap(), 3);
    }

    #[test]
    fn duplicate_event_id_with_different_material_is_rejected() {
        let store = InMemoryEventStateStore::new("event-state-store.test", CountProjector);
        store
            .append(CountEvent {
                event_id: "event-a".to_string(),
                amount: 3,
            })
            .unwrap();

        let error = store
            .append(CountEvent {
                event_id: "event-a".to_string(),
                amount: 4,
            })
            .unwrap_err();

        assert!(matches!(
            error,
            EventStateStoreError::ConflictingEventMaterial { .. }
        ));
        assert_eq!(store.with_state(|state| state.total).unwrap(), 3);
    }

    #[test]
    fn file_store_recovers_from_checkpoint_plus_delta() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.log");
        {
            let store = EventStateStore::open(config(path.clone()), CountProjector).unwrap();
            store
                .append(CountEvent {
                    event_id: "event-a".to_string(),
                    amount: 1,
                })
                .unwrap();
            store
                .append(CountEvent {
                    event_id: "event-b".to_string(),
                    amount: 2,
                })
                .unwrap();
            store
                .append(CountEvent {
                    event_id: "event-c".to_string(),
                    amount: 3,
                })
                .unwrap();
        }

        let recovered = EventStateStore::open(config(path), CountProjector).unwrap();

        assert_eq!(recovered.with_state(|state| state.total).unwrap(), 6);
    }

    #[test]
    fn file_store_creates_missing_parent_directory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("state").join("events.log");
        {
            let store = EventStateStore::open(config(path.clone()), CountProjector).unwrap();
            store
                .append(CountEvent {
                    event_id: "event-a".to_string(),
                    amount: 7,
                })
                .unwrap();
        }

        let recovered = EventStateStore::open(config(path), CountProjector).unwrap();

        assert_eq!(recovered.with_state(|state| state.total).unwrap(), 7);
    }

    #[test]
    fn file_store_recovers_checkpoint_larger_than_one_log_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.log");
        let mut config = EventStateStoreConfig::new(path.clone(), "event-state-store.large");
        config.initial_capacity = 1024 * 1024;
        config.grow_increment = 1024 * 1024;
        config.checkpoint_every_events = Some(2);
        config.checkpoint_chunk_bytes = 512;
        config.sync_after_append = true;
        {
            let store = EventStateStore::open(config.clone(), LargeProjector).unwrap();
            store
                .append(LargeEvent {
                    event_id: "large-a".to_string(),
                    bytes: vec![7; 4096],
                })
                .unwrap();
            store
                .append(LargeEvent {
                    event_id: "large-b".to_string(),
                    bytes: vec![9; 4096],
                })
                .unwrap();
            store
                .append(LargeEvent {
                    event_id: "large-c".to_string(),
                    bytes: vec![11; 1024],
                })
                .unwrap();
        }

        let recovered = EventStateStore::open(config, LargeProjector).unwrap();

        assert_eq!(
            recovered.with_state(|state| state.accepted.len()).unwrap(),
            3
        );
        assert_eq!(
            recovered
                .with_state(|state| state.accepted.iter().map(Vec::len).sum::<usize>())
                .unwrap(),
            9216
        );
    }

    #[test]
    fn recovery_rejects_sequence_gap() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.log");
        let config = config(path.clone());
        {
            let log = MmapLog::open(MmapLogConfig {
                path,
                initial_capacity: config.initial_capacity,
                grow_increment: config.grow_increment,
                slab_size: config.slab_size,
                cached_extent_multiplier: config.cached_extent_multiplier,
                crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
            })
            .unwrap();
            let mut scanned = AcceptedState::<()>::empty(&config.namespace);
            append_test_event(&log, &config, &mut scanned, "event-a", 1);
            append_test_event_with_sequence(&log, &config, &mut scanned, "event-b", 1, 3);
        }

        let error = match EventStateStore::open(config, CountProjector) {
            Ok(_) => panic!("sequence gap should fail recovery"),
            Err(error) => error,
        };

        assert!(matches!(
            error,
            EventStateStoreError::EventSequenceGap {
                expected: 2,
                found: 3
            }
        ));
    }

    #[test]
    fn recovery_rejects_duplicate_physical_event_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.log");
        let config = config(path.clone());
        {
            let log = MmapLog::open(MmapLogConfig {
                path,
                initial_capacity: config.initial_capacity,
                grow_increment: config.grow_increment,
                slab_size: config.slab_size,
                cached_extent_multiplier: config.cached_extent_multiplier,
                crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
            })
            .unwrap();
            let mut scanned = AcceptedState::<()>::empty(&config.namespace);
            append_test_event(&log, &config, &mut scanned, "event-a", 1);
            append_test_event(&log, &config, &mut scanned, "event-a", 2);
        }

        let error = match EventStateStore::open(config, CountProjector) {
            Ok(_) => panic!("duplicate physical event id should fail recovery"),
            Err(error) => error,
        };

        assert!(matches!(
            error,
            EventStateStoreError::DuplicatePhysicalEventId { .. }
        ));
    }

    #[test]
    fn recovery_rejects_checkpoint_commit_missing_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.log");
        let config = config(path.clone());
        {
            let log = MmapLog::open(MmapLogConfig {
                path,
                initial_capacity: config.initial_capacity,
                grow_increment: config.grow_increment,
                slab_size: config.slab_size,
                cached_extent_multiplier: config.cached_extent_multiplier,
                crc_recovery_policy: CrcRecoveryPolicy::TruncateAtCorruption,
            })
            .unwrap();
            let mut scanned = AcceptedState::<()>::empty(&config.namespace);
            append_test_event(&log, &config, &mut scanned, "event-a", 1);
            append_test_event(&log, &config, &mut scanned, "event-b", 2);
            let payload = CheckpointPayload {
                schema_version: RECORD_SCHEMA_VERSION,
                event_count: scanned.event_count,
                prefix_hash: scanned.prefix_hash.clone(),
                event_index: scanned.event_index.clone(),
                projection: CountState { total: 3 },
            };
            let mut payload_bytes = Vec::new();
            ciborium::ser::into_writer(&payload, &mut payload_bytes).unwrap();
            let payload_hash = Multihash::hash(&payload_bytes).to_code_hex();
            let checkpoint_id = checkpoint_id_for(
                &config.namespace,
                scanned.event_count,
                &scanned.prefix_hash,
                &payload_hash,
            );
            let split_at = payload_bytes.len() / 2;
            append_record(
                &log,
                &config,
                &StoredRecord::<()>::CheckpointChunk(CheckpointChunkRecord {
                    schema_version: RECORD_SCHEMA_VERSION,
                    checkpoint_id: checkpoint_id.clone(),
                    event_count: scanned.event_count,
                    prefix_hash: scanned.prefix_hash.clone(),
                    payload_hash: payload_hash.clone(),
                    chunk_index: 0,
                    chunk_count: 2,
                    bytes: payload_bytes[..split_at].to_vec(),
                }),
            )
            .unwrap();
            append_record(
                &log,
                &config,
                &StoredRecord::<()>::CheckpointCommit(CheckpointCommitRecord {
                    schema_version: RECORD_SCHEMA_VERSION,
                    checkpoint_id,
                    event_count: scanned.event_count,
                    prefix_hash: scanned.prefix_hash.clone(),
                    payload_hash,
                    chunk_count: 2,
                }),
            )
            .unwrap();
        }

        let error = match EventStateStore::open(config, CountProjector) {
            Ok(_) => panic!("checkpoint commit with missing chunk should fail recovery"),
            Err(error) => error,
        };

        assert!(matches!(
            error,
            EventStateStoreError::MissingCheckpointChunk { chunk_index: 1, .. }
        ));
    }

    fn append_test_event(
        log: &MmapLog,
        config: &EventStateStoreConfig,
        scanned: &mut AcceptedState<()>,
        event_id: &str,
        amount: u64,
    ) {
        append_test_event_with_sequence(
            log,
            config,
            scanned,
            event_id,
            amount,
            scanned.event_count + 1,
        );
        scanned.event_count += 1;
        let event = CountEvent {
            event_id: event_id.to_string(),
            amount,
        };
        let event_hash = bincode::serialize(&event)
            .map(|bytes| Multihash::hash(&bytes).to_code_hex())
            .unwrap();
        scanned.prefix_hash =
            extend_prefix_hash(&config.namespace, &scanned.prefix_hash, &event_hash);
        scanned.event_index.insert(
            event_id.to_string(),
            IndexedAcceptedEvent {
                receipt: StoreAppendReceipt {
                    event_count_after_append: scanned.event_count,
                    event_id: event_id.to_string(),
                },
                event_hash,
            },
        );
    }

    fn append_test_event_with_sequence(
        log: &MmapLog,
        config: &EventStateStoreConfig,
        scanned: &mut AcceptedState<()>,
        event_id: &str,
        amount: u64,
        sequence: u64,
    ) {
        let event = CountEvent {
            event_id: event_id.to_string(),
            amount,
        };
        let event_hash = bincode::serialize(&event)
            .map(|bytes| Multihash::hash(&bytes).to_code_hex())
            .unwrap();
        let prefix_hash_after =
            extend_prefix_hash(&config.namespace, &scanned.prefix_hash, &event_hash);
        let record = StoredRecord::Event(EventRecord {
            schema_version: RECORD_SCHEMA_VERSION,
            sequence,
            event_id: event_id.to_string(),
            event_hash,
            prefix_hash_after,
            event,
        });
        append_record(log, config, &record).unwrap();
    }
}

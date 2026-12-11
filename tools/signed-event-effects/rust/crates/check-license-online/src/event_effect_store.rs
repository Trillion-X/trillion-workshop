use std::path::PathBuf;

use event_state_store::{
    EventProjector, EventStateStore, EventStateStoreConfig, EventStateStoreError,
    InMemoryEventStateStore, StoreAppendReceipt,
};
use serde::{Deserialize, Serialize};
use signed_event_effects::{canonical_hash, SignedEvent};

use crate::error::CheckLicenseOnlineError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppendReceipt {
    pub accepted_event_count_after_append: u64,
    pub event_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AcceptedSignedEventRecord {
    pub event: SignedEvent,
}

impl AcceptedSignedEventRecord {
    fn event_id(&self) -> &str {
        &self.event.payload.event_id
    }
}

pub trait AcceptedSignedEventStore: Send + Sync {
    fn append_signed_event(
        &self,
        event: SignedEvent,
    ) -> Result<AppendReceipt, CheckLicenseOnlineError>;

    fn load_signed_events(&self) -> Result<Vec<SignedEvent>, CheckLicenseOnlineError>;
}

const ACCEPTED_SIGNED_EVENT_STORE_NAMESPACE: &str = "check-license-online.signed-event-effects";

pub struct FileAcceptedSignedEventStore {
    store: EventStateStore<AcceptedSignedEventRecord, AcceptedSignedEventProjector>,
}

impl FileAcceptedSignedEventStore {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, CheckLicenseOnlineError> {
        let config = EventStateStoreConfig::new(path, ACCEPTED_SIGNED_EVENT_STORE_NAMESPACE);
        let store = EventStateStore::open(config, AcceptedSignedEventProjector)
            .map_err(event_effect_store_error)?;
        Ok(Self { store })
    }

    fn append_event(
        &self,
        event: AcceptedSignedEventRecord,
    ) -> Result<AppendReceipt, CheckLicenseOnlineError> {
        self.store
            .append(event)
            .map(map_receipt)
            .map_err(event_effect_store_error)
    }

    fn with_state<T>(
        &self,
        f: impl FnOnce(&AcceptedSignedEventProjectionState) -> T,
    ) -> Result<T, CheckLicenseOnlineError> {
        self.store.with_state(f).map_err(event_effect_store_error)
    }
}

impl AcceptedSignedEventStore for FileAcceptedSignedEventStore {
    fn append_signed_event(
        &self,
        event: SignedEvent,
    ) -> Result<AppendReceipt, CheckLicenseOnlineError> {
        self.append_event(AcceptedSignedEventRecord { event })
    }

    fn load_signed_events(&self) -> Result<Vec<SignedEvent>, CheckLicenseOnlineError> {
        self.with_state(|state| state.events.clone())
    }
}

pub struct InMemoryAcceptedSignedEventStore {
    store: InMemoryEventStateStore<AcceptedSignedEventRecord, AcceptedSignedEventProjector>,
}

impl InMemoryAcceptedSignedEventStore {
    pub fn new() -> Self {
        Self {
            store: InMemoryEventStateStore::new(
                ACCEPTED_SIGNED_EVENT_STORE_NAMESPACE,
                AcceptedSignedEventProjector,
            ),
        }
    }

    fn append_event(
        &self,
        event: AcceptedSignedEventRecord,
    ) -> Result<AppendReceipt, CheckLicenseOnlineError> {
        self.store
            .append(event)
            .map(map_receipt)
            .map_err(event_effect_store_error)
    }

    fn with_state<T>(
        &self,
        f: impl FnOnce(&AcceptedSignedEventProjectionState) -> T,
    ) -> Result<T, CheckLicenseOnlineError> {
        self.store.with_state(f).map_err(event_effect_store_error)
    }
}

impl Default for InMemoryAcceptedSignedEventStore {
    fn default() -> Self {
        Self::new()
    }
}

impl AcceptedSignedEventStore for InMemoryAcceptedSignedEventStore {
    fn append_signed_event(
        &self,
        event: SignedEvent,
    ) -> Result<AppendReceipt, CheckLicenseOnlineError> {
        self.append_event(AcceptedSignedEventRecord { event })
    }

    fn load_signed_events(&self) -> Result<Vec<SignedEvent>, CheckLicenseOnlineError> {
        self.with_state(|state| state.events.clone())
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct AcceptedSignedEventProjectionState {
    events: Vec<SignedEvent>,
}

impl AcceptedSignedEventProjectionState {
    fn apply_event(&mut self, event: AcceptedSignedEventRecord) {
        self.events.push(event.event);
    }
}

struct AcceptedSignedEventProjector;

impl EventProjector<AcceptedSignedEventRecord> for AcceptedSignedEventProjector {
    type State = AcceptedSignedEventProjectionState;

    fn event_id<'a>(&self, event: &'a AcceptedSignedEventRecord) -> &'a str {
        event.event_id()
    }

    fn event_hash(
        &self,
        event: &AcceptedSignedEventRecord,
    ) -> Result<String, EventStateStoreError> {
        canonical_hash(event).map_err(|error| EventStateStoreError::Serialize(error.to_string()))
    }

    fn apply(&self, state: &mut Self::State, event: AcceptedSignedEventRecord) {
        state.apply_event(event);
    }
}

fn map_receipt(receipt: StoreAppendReceipt) -> AppendReceipt {
    AppendReceipt {
        accepted_event_count_after_append: receipt.event_count_after_append,
        event_id: receipt.event_id,
    }
}

fn event_effect_store_error(error: EventStateStoreError) -> CheckLicenseOnlineError {
    match error {
        EventStateStoreError::ConflictingEventMaterial { .. }
        | EventStateStoreError::EmptyEventId
        | EventStateStoreError::EmptyEventHash
        | EventStateStoreError::ProjectionRejected(_) => {
            CheckLicenseOnlineError::invalid_request(error.to_string())
        }
        _ => CheckLicenseOnlineError::internal_error(format!("signed event effect store: {error}")),
    }
}

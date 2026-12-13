// src/serve/mod.rs
//
// Purpose: One run of the Namespace tool: the person's files (the account files of this crate) served from one state folder.
// `mcp` answers each operation of the account files' routes DATA as an MCP tool over stdio (`mcp.rs`), through the door
// (`AccountFilesDoor::call_with_control_fitting`); the engine runs it as a session that takes calls, so every caller (an AI,
// a device's folder) reaches the files through the engine's one door and the run opens no port.
//
// Non-Negotiable Invariants:
// - The store credential reaches the run only on the file descriptors the engine attached, is read once into `secrets::Held`,
//   and is never printed, logged or put in an answer.
// - A call never makes the person's files: the first run makes them (`ensure_files`) from the attached connection's own facts, and
//   every later call finds the rows that are there.
// - Every call stops taking steps in time to answer inside its deadline (`ANSWER_MARGIN`), and a call asked to stop
//   (the caller went away) takes no later step.
//
// Key Concepts:
// - `Namespace` is the door, the person's rows, the state folder and the account name a run serves; `Namespace::call` is the one call.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

pub mod mcp;
pub mod reads;
pub mod rows;
pub mod send_files;
pub mod settings;
pub mod shares;

use live_namespace::{
    account_files::{
        account_routes::{AccountFilesDoor, Failure},
        CallControl,
        bind::{self, NewAccountFiles},
        front,
        settings::call_deadline,
        usage,
    },
    secrets::{self, Held},
    store::{
        by_calls::RowsByCalls,
        link::Link,
        through_the_door::Door,
        SqlStore, Store,
    },
};
use serde_json::Value;
use settings::{Rows, Settings};
use std::{
    error::Error,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// How long before a call's deadline it takes its last step, so it can check its caller again and answer in time (the
/// engine's door margin, src/native_boot/mcp_local.rs `ACCOUNT_FILES_ANSWER_MARGIN`).
const ANSWER_MARGIN: Duration = Duration::from_millis(500);

type Refusal = Box<dyn Error + Send + Sync>;

/// The fixed startup boundaries of a sender. These labels contain no input, path or attached value.
#[derive(Clone, Copy, Debug)]
pub(crate) enum StartupStage {
    Settings,
    Namespace,
    AccountDoor,
    CreateState,
    ResolveState,
    AttachFields,
    OpenRows,
    HearRows,
    NamesDoor,
    ReadFront,
    BindFiles,
    Home,
}

impl StartupStage {
    fn name(self) -> &'static str {
        match self {
            Self::Settings => "settings",
            Self::Namespace => "namespace",
            Self::AccountDoor => "account_door",
            Self::CreateState => "state_create",
            Self::ResolveState => "state_resolve",
            Self::AttachFields => "attach_fields",
            Self::OpenRows => "rows_open",
            Self::HearRows => "rows_hear",
            Self::NamesDoor => "names_door",
            Self::ReadFront => "read_front",
            Self::BindFiles => "files_bind",
            Self::Home => "home",
        }
    }
}

/// Keep the real error and its boundary together. Other commands retain the original Display/source behavior;
/// only Send renders `sender_startup_refusal`, which never formats this source error.
#[derive(Debug)]
struct StartupRefusal {
    stage: StartupStage,
    source: Refusal,
}

impl std::fmt::Display for StartupRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { std::fmt::Display::fmt(&self.source, f) }
}
impl Error for StartupRefusal {
    fn source(&self) -> Option<&(dyn Error + 'static)> { Some(self.source.as_ref()) }
}
fn at_startup(stage: StartupStage, source: impl Into<Refusal>) -> Refusal {
    Box::new(StartupRefusal { stage, source: source.into() })
}

/// Existing non-sender callers receive the original error object, including its downcast and source chain.
fn without_startup_stage(mut error: Refusal) -> Refusal {
    loop {
        match error.downcast::<StartupRefusal>() {
            Ok(refused) => error = refused.source,
            Err(original) => return original,
        }
    }
}

/// A failed Send startup still exits nonzero, but its answer contains only this fixed stage and typed refusal class.
/// The engine continues to withhold any output containing a mounted value. Never send an error's Display/Debug,
/// path, attached field name/value, or Cause condition here: foreign Causes can hold runtime error text.
/// No outcome or retry safety is inferred; an earlier startup boundary may already have kept rows.
pub(crate) fn sender_startup_refusal(stage: StartupStage, error: Option<&(dyn Error + 'static)>) -> String {
    let (stage, error) = match error.and_then(|error| error.downcast_ref::<StartupRefusal>()) {
        Some(refused) => (refused.stage, Some(refused.source.as_ref() as &(dyn Error + 'static))),
        None => (stage, error),
    };
    let cause = match error {
        Some(error) if error.is::<std::io::Error>() => {
            let error = error.downcast_ref::<std::io::Error>().expect("the type was checked");
            serde_json::json!({"kind": "io", "io_kind": format!("{:?}", error.kind()), "os_code": error.raw_os_error()})
        }
        Some(error) if error.is::<live_namespace::store::Error>() => {
            let error = error.downcast_ref::<live_namespace::store::Error>().expect("the type was checked");
            serde_json::json!({"kind": "records", "record_kind": error.kind()})
        }
        Some(error) if error.is::<secrets::Error>() => {
            let kind = match error.downcast_ref::<secrets::Error>().expect("the type was checked") {
                secrets::Error::NotHeld(..) => "not_held",
                secrets::Error::Refused(..) => "refused",
                secrets::Error::Unavailable(..) => "unavailable",
            };
            serde_json::json!({"kind": "attached_fields", "field_kind": kind})
        }
        Some(error) if error.is::<settings::Refused>() => serde_json::json!({"kind": "settings"}),
        Some(_) => serde_json::json!({"kind": "unclassified"}),
        None => serde_json::json!({"kind": "unavailable"}),
    };
    serde_json::json!({"code": "namespace_unavailable", "operation": "send-files", "stage": stage.name(), "cause": cause}).to_string()
}

/// The person's files served by this run.
pub struct Namespace {
    door: &'static AccountFilesDoor,
    state: PathBuf,
    store: Store,
    account: String,
    call_limit: Duration,
    /// The https address a share opens at; none, and `share_file` is refused.
    share: Option<String>,
    /// The computer the run is on, `{id, label}` as the engine filled it; null for a run the engine did not start.
    computer: Value,
    /// Every operation a call may name: the door's and `THIS_COMPUTER`.
    operations: Vec<String>,
}

/// The one operation the run answers itself, not the door: the computer it is on.
const THIS_COMPUTER: &str = "this_computer";

/// The folder of the run's own folder a raw span's bytes are written in.
const BYTE_RESULTS: &str = "byte-results";

impl Namespace {
    /// Open the run: read the attached connections once, open the person's rows, make the files on a first run, and start the
    /// usage flush.
    pub fn open(settings: &Settings, state: &Path, computer: Value) -> Result<Self, Refusal> {
        Self::open_at_startup(settings, state, computer).map_err(without_startup_stage)
    }

    /// The same startup owner, retaining its static failing boundary for the sender's safe nonzero answer.
    pub(crate) fn open_for_sender(settings: &Settings, state: &Path) -> Result<Self, Refusal> {
        Self::open_at_startup(settings, state, Value::Null)
    }

    fn open_at_startup(settings: &Settings, state: &Path, computer: Value) -> Result<Self, Refusal> {
        let door = AccountFilesDoor::shipped().ok_or_else(|| at_startup(StartupStage::AccountDoor, "the account files door DATA is refused"))?;
        let (state, held, store) = open_rows_at_startup(settings, state)?;
        // The road this run's ranged reads take (the Files front, when this run's own state folder holds its switch), decided once.
        front::choose(&state).map_err(|error| at_startup(StartupStage::ReadFront, error))?;
        ensure_files(&store, settings, &held).map_err(|error| at_startup(StartupStage::BindFiles, error))?;
        usage::flush_rows_every(door.usage_flush_period(), |line| live_namespace::quiet_eprintln!("{line}"));
        let share = settings.share.as_ref().map(|share| share.origin.clone());
        let operations = door.operations().iter().cloned().chain([THIS_COMPUTER.to_owned()]).collect();
        Ok(Self { door, state, store, account: settings.account.clone(), call_limit: Duration::from_secs(settings.call_seconds), share,
            computer, operations })
    }

    /// The person's rows, opened as a run opens them, for a command that only reads or binds them.
    pub fn rows(settings: &Settings, state: &Path) -> Result<Store, Refusal> {
        Ok(open_rows(settings, state)?.2)
    }

    /// The operations this run answers: the routes DATA's and `this_computer`.
    pub fn operations(&self) -> &[String] {
        &self.operations
    }

    /// One call of the account files' operation `operation`. `current` is asked before every step: when it answers no
    /// (the caller went away) the call takes no later step. `fits` bounds a read's answer to the message that carries it.
    /// `answer_now` gives the call's answer before the call ends (a raw span's, at its first byte).
    pub fn call(
        &self,
        operation: &str,
        input: &Value,
        current: Arc<dyn Fn() -> bool + Send + Sync>,
        fits: &dyn Fn(&Value) -> bool,
        answer_now: Arc<dyn Fn(&Value) + Send + Sync>,
    ) -> Result<Value, Failure> {
        if operation == THIS_COMPUTER {
            return Ok(serde_json::json!({"id": self.computer["id"], "label": self.computer["label"]}));
        }
        let limit = call_deadline(Instant::now(), self.call_limit, input);
        let until = limit.checked_sub(ANSWER_MARGIN).unwrap_or(limit);
        let live = {
            let current = current.clone();
            Arc::new(move || Instant::now() < limit && current()) as Arc<dyn Fn() -> bool + Send + Sync>
        };
        let mut control = CallControl::new(until, live, self.door.bytes_let_in());
        if let Some(origin) = &self.share {
            control = control.with_share_origin(origin);
        }
        // A raw span's bytes are a file in the run's own folder, answered at its first byte: the engine hands them to the caller
        // raw as the file grows and removes it (the row's `session.byte_result`).
        control = control.with_byte_results(self.state.clone(), BYTE_RESULTS, answer_now);
        self.door.call_with_control_fitting(&self.state, &self.store, &self.account, operation, input, control, fits)
    }

}

/// The state folder (made when it is not there, readable by its owner only), what the run holds of its attached connections, and the
/// person's rows opened as `settings` says: a SQL store this run opens itself, or the rows another tool's session keeps, reached by
/// calls through this run's door (so this run never holds that database's login).
pub(crate) fn open_rows(settings: &Settings, state: &Path) -> Result<(PathBuf, Arc<Held>, Store), Refusal> {
    open_rows_at_startup(settings, state).map_err(without_startup_stage)
}

fn open_rows_at_startup(settings: &Settings, state: &Path) -> Result<(PathBuf, Arc<Held>, Store), Refusal> {
    make_private_folder(state).map_err(|error| at_startup(StartupStage::CreateState, error))?;
    let state = std::fs::canonicalize(state).map_err(|error| at_startup(StartupStage::ResolveState, error))?;
    let fields: Vec<(&str, &str, i32)> = settings.attached.iter().map(|attached| (attached.service.as_str(), attached.field.as_str(), attached.fd)).collect();
    let held = secrets::keep(Held::from_descriptors(&fields).map_err(|error| at_startup(StartupStage::AttachFields, error))?);
    let sql: Option<Arc<SqlStore>> = match &settings.store {
        Rows::Sqlite { file } => Some(Arc::new(SqlStore::open(
            Link::sqlite(&state.join(file)).map_err(|error| at_startup(StartupStage::OpenRows, error))?
        ).map_err(|error| at_startup(StartupStage::OpenRows, error))?)),
        // A second connection hears every other process's commits, so a wait for a change (`list_changes`) wakes at once on any computer.
        Rows::Postgres { connection } => {
            let connection = held.plain(connection).map_err(|_| at_startup(StartupStage::AttachFields, "the database connection is not attached: attach it to start the run"))?;
            Some(Arc::new(SqlStore::postgres(connection.as_str())
                .map_err(|error| at_startup(StartupStage::OpenRows, error))?
                .hearing().map_err(|error| at_startup(StartupStage::HearRows, error))?))
        }
        Rows::Run { .. } => None,
    };
    let store: Store = match (&sql, &settings.store) {
        (Some(sql), _) => sql.clone(),
        (None, Rows::Run { tool, fd }) => Arc::new(RowsByCalls::new(Door::from_descriptor(*fd, tool)
            .map_err(|error| at_startup(StartupStage::NamesDoor, error))?.sender())),
        (None, _) => return Err(at_startup(StartupStage::OpenRows, "the rows were not opened")),
    };
    Ok((state, held, store))
}

/// Make the state folder when it is not there, readable by its owner only.
fn make_private_folder(state: &Path) -> Result<(), Refusal> {
    use std::os::unix::fs::DirBuilderExt as _;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(state)?;
    Ok(())
}

/// Make the person's files on a first run, from the facts of the attached connection: an S3-compatible store, the key id its
/// requests are signed with, and the folder every key starts in. Files that are there are left as they are.
fn ensure_files(store: &Store, settings: &Settings, held: &Held) -> Result<(), Refusal> {
    if bind::binding_in(store).is_some() {
        return Ok(());
    }
    let fact = |field: &str| -> Result<String, Refusal> {
        let name = secrets::held_name(secrets::SERVICE, field).map_err(|error| error.to_string())?;
        Ok(held.plain(&name).map_err(|_| format!("the files-store connection holds no {field}: attach it to start the first run"))?.to_string())
    };
    let files = NewAccountFiles {
        endpoint: fact("endpoint")?,
        bucket: fact("bucket")?,
        region: fact("region")?,
        key_id: fact("key-id")?,
        key_prefix: settings.key_prefix.clone(),
    };
    if !files.valid() {
        return Err("the files-store connection does not hold together (an https endpoint, plain names)".into());
    }
    if !held.holds(&secrets::held_name(secrets::SERVICE, "secret").map_err(|error| error.to_string())?) {
        return Err("the files-store connection holds no secret: attach it to start the first run".into());
    }
    bind::make_new(store, &settings.account, Some(&files)).map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod startup_tests {
    use super::*;

    const PRIVATE_TEXT: &str = "synthetic-credential-DO-NOT-PRINT /private/account/file https://private.invalid/key";

    fn decoded(stage: StartupStage, error: Option<&(dyn Error + 'static)>) -> Value {
        let text = sender_startup_refusal(stage, error);
        for private in ["synthetic-credential", "/private/", "private.invalid", "DO-NOT-PRINT"] {
            assert!(!text.contains(private), "startup diagnostics exposed error contents: {text}");
        }
        let answer: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(answer["code"], "namespace_unavailable");
        assert_eq!(answer["operation"], "send-files");
        assert!(answer.get("outcome").is_none(), "a startup error must not assert no earlier effects");
        answer
    }

    #[test]
    fn sender_startup_io_diagnostics_keep_the_real_kind_without_error_text() {
        let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, PRIVATE_TEXT);
        let answer = decoded(StartupStage::CreateState, Some(&error));
        assert_eq!(answer["stage"], "state_create");
        assert_eq!(answer["cause"], serde_json::json!({"kind": "io", "io_kind": "PermissionDenied", "os_code": null}));
        let os_error = std::io::Error::from_raw_os_error(libc::EACCES);
        assert_eq!(decoded(StartupStage::ResolveState, Some(&os_error))["cause"]["os_code"], libc::EACCES);
    }

    #[test]
    fn sender_startup_record_classes_never_render_dynamic_cause_conditions() {
        use live_namespace::{refusal_cause::Cause, store::Error as RowsError};
        let cause = || Cause::__caller_detail(module_path!(), PRIVATE_TEXT.to_owned());
        for (error, kind) in [
            (RowsError::Conflict(cause()), "conflict"),
            (RowsError::Invalid(PRIVATE_TEXT, cause()), "invalid"),
            (RowsError::Unavailable(cause()), "unavailable"),
            (RowsError::OutcomeUnknown(cause()), "outcome_unknown"),
        ] {
            let answer = decoded(StartupStage::NamesDoor, Some(&error));
            assert_eq!(answer["stage"], "names_door");
            assert_eq!(answer["cause"], serde_json::json!({"kind": "records", "record_kind": kind}));
        }
    }

    #[test]
    fn sender_startup_attached_field_classes_never_render_names_or_values() {
        use live_namespace::refusal_cause::Cause;
        let cause = || Cause::__caller_detail(module_path!(), PRIVATE_TEXT.to_owned());
        for (error, kind) in [
            (secrets::Error::NotHeld(PRIVATE_TEXT.to_owned(), cause()), "not_held"),
            (secrets::Error::Refused(PRIVATE_TEXT, cause()), "refused"),
            (secrets::Error::Unavailable(PRIVATE_TEXT, cause()), "unavailable"),
        ] {
            let answer = decoded(StartupStage::AttachFields, Some(&error));
            assert_eq!(answer["stage"], "attach_fields");
            assert_eq!(answer["cause"], serde_json::json!({"kind": "attached_fields", "field_kind": kind}));
        }
    }

    #[test]
    fn sender_startup_preserves_the_actual_stage_and_other_commands_error_display() {
        let error = at_startup(StartupStage::CreateState, std::io::Error::new(std::io::ErrorKind::PermissionDenied, PRIVATE_TEXT));
        assert_eq!(error.to_string(), PRIVATE_TEXT, "the shared owner preserves other callers' existing error display");
        assert!(error.source().unwrap().is::<std::io::Error>());
        let answer = decoded(StartupStage::Namespace, Some(error.as_ref()));
        assert_eq!(answer["stage"], "state_create", "the actual failing boundary is kept");
        assert_eq!(answer["cause"]["io_kind"], "PermissionDenied");
        let original = without_startup_stage(error);
        assert!(original.is::<std::io::Error>(), "other callers keep the original downcast type");
        assert_eq!(original.to_string(), PRIVATE_TEXT);
        let unknown: Refusal = PRIVATE_TEXT.into();
        assert_eq!(decoded(StartupStage::Namespace, Some(unknown.as_ref()))["cause"]["kind"], "unclassified");
        let home = decoded(StartupStage::Home, None);
        assert_eq!(home["stage"], "home");
        assert_eq!(home["cause"]["kind"], "unavailable");
    }
}

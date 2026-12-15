// src/account_files/mod.rs
//
// Purpose: The person's files (every file they keep) served by trillion-local: the file list lives in record store
// records, the bytes live in S3-compatible object stores. This module answers the account files' existing tool contract
// (the Worker's `src/file-tools.mjs`: list_files, find_file, files_summary, show_file, read_file, write_file) with
// the same field names, so a client that spoke to the hosted Worker reads the same shapes here, and the generic name
// operations (`names.rs`: find_names, move_names, copy_names, set_aside, put_back, list_set_aside, forget_set_aside,
// retire_names), the byte release of files deleted for good (`release.rs`: queue_release, release_gone_bytes,
// list_released) and the results kept about files (`results.rs`).
//
// Non-Negotiable Invariants:
// - Every read is bounded: a list page is one scope walk plus one batch get of the page's files (at most 1000
//   names); a lookup is at most three gets; a byte read asks the store for exactly the asked range (at most 256 KiB)
//   and never a whole object.
// - Every change is records: an upload keeps its bytes in a store first, then writes the file record, then the name
//   record. A crash between them leaves a stored, unnamed file (the contract already shows unnamed files), never a
//   name without bytes.
// - Nothing here deletes bytes in a store but the byte release (`release.rs`), and only an object nothing names.
// - New bytes land only in a store whose origin record takes new bytes (`Origin::takes_new_bytes`); a store being
//   emptied into another answers reads of what it still holds and takes nothing new.
//
// Key Concepts (record layout; account = the person's account, resource = one scope per kind of fact):
// - `@namespace/names<folder>`: one record per name in that folder, id = the full name. A list page is one
//   `list_page` walk of the scope: the id order is the old `ORDER BY name` (both compare UTF-8 bytes).
// - `@namespace/folders<folder>`: one record per child folder, id = the child folder's full path.
// - `@namespace/set-aside/names<folder>` and `@namespace/set-aside/folders<folder>`: the same two trees for names set
//   aside (`Tree`): a name set aside keeps its record there, kind `namespace-set-aside`, and its file no longer lists
//   it; putting it back moves it home.
// - `@namespace/files`: one record per content identity (`1f:` + BLAKE3 hex): size, media type, store, key, span
//   count, aliases and names.
// - `@namespace/spans`: a chunked file's spans (offset, length, chunk), apart from the file so list pages stay small.
// - `@namespace/chunks`: one record per chunk: its store and key (the one record a chunk's location lives in).
// - `ALIASES`: alias identity (`12:`) -> file identity.
// - `@namespace/origins`: the account's stores (`objects::Origin`).
// - `@namespace/home`: the one record (`this`) holding the account files' own random binding, which a real store's origin
//   names (tied to the account) to take new bytes (`bind.rs`). Inside the account files, so a copy or restore keeps it.
// - `@namespace/file-shares`: one record per share of a file (`share_file`), id = 32 random hex digits: the file's facts, the BLAKE3
//   of the share's key (never the key), `can`, `published`, `revoked_at`, `expires_at`, `made_at`. The byte route reads it on every request.
// - `@namespace/uploads`: uploads that were in progress when the hosted Worker stopped.
// - `@namespace/usage`: the account's own usage counts, one row per UTC day (`usage.rs`): stored bytes (level and
//   written), source bytes read and tool work milliseconds, written off the request path. No price lives here.
// - `recent.rs` `RECENT_FILES` and `RECENT_ORDER`: the files the person used most recently, one row per file and one
//   newest-first order row. The facts kept about each file are its results of kind DATA `facts.kind` (`results.rs`).
// - Totals (`files_summary`) are record store declared totals (`settings.json` `totals`), kept in the same write as the record.
//
// Security Considerations:
// - Credentials never enter a record: an origin record names vault values; `objects.rs` signs through the vault.
// - Names and identities are bounded and NUL-free (record store validates every scope and id).
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

pub mod account_routes;
pub mod bind;
pub mod block_copies;
pub mod counters;
pub mod folder;
pub mod front;
pub mod import_index;
pub mod keep_bytes;
pub mod import_results;
pub mod move_many;
pub(crate) mod names;
pub mod media_type;
pub mod objects;
mod paged_spans;
pub mod recent;
mod release;
mod results;
mod secrets;
pub mod settings;
pub mod source_reads;
mod span_repair;
pub mod tidy;
pub mod usage;
pub(crate) mod words;
mod write;

use self::objects::{MOST_SHARE_SECONDS, ObjectError, Objects, Origin, S3Objects, Secrets};
use crate::{
    store::{Error, MAX_PAGE_ITEMS, Mutation, Record, Store},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use content_crypto::advanced::blake3;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt,
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

/// Transient control for one account files call. It owns only the caller's live
/// checker and clock, never a credential or the capability whose life it
/// checks. Each record commit and byte-operation boundary checks it afresh.
/// It always carries exactly one byte check (`source_reads::Admission`):
/// every physical read and write goes through it, and a defaulted control's
/// `Admission::none()` refuses every physical read and write.
#[derive(Clone)]
pub struct CallControl {
    until: Option<Instant>,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
    admission: source_reads::Admission,
    /// The https address a share opens at (`<origin>/share/<id>/<key>`); none, and a share is refused.
    share_origin: Option<String>,
    idle: Option<Duration>,
    /// The run's own folder, the folder in it a raw span's bytes are written to (`read_file_span` with `raw`) and how a raw span
    /// gives its answer at its first byte; a raw piece (`write_file_piece` `content_file`) is read from the run's own folder. None,
    /// and both are refused.
    byte_results: Option<ByteResults>,
    /// The bytes of this call go to a relay that hands them on and counts what it hands on itself (`serve-reads` under
    /// do-work/files-stream.mjs, which tells its deliveries with `delivered`): `read_range_into` then counts no delivery.
    relayed: bool,
    /// The holder the block copies keep this call's blocks for, until it releases them (`BlockCopies::release`): a reader that
    /// reads a recording more than once (a pose pass, then a describe pass) finds its blocks kept however many others read.
    hold: Option<String>,
}

/// Where a run's raw bytes are (`CallControl::with_byte_results`).
#[derive(Clone)]
struct ByteResults {
    root: PathBuf,
    folder: String,
    /// Gives the call's answer now, before the call ends; the call's own end then gives none.
    answer_now: Arc<dyn Fn(&Value) + Send + Sync>,
}
impl Default for CallControl {
    fn default() -> Self {
        Self {
            until: None,
            current: Arc::new(|| true),
            admission: source_reads::Admission::none(),
            share_origin: None,
            idle: None,
            byte_results: None,
            relayed: false,
            hold: None,
        }
    }
}
impl CallControl {
    /// Control one call's byte requests directly through the same owner used by
    /// the account files routes. Cancellation can be composed into `current`; the
    /// caller's byte check meters every physical read and write.
    pub fn new(
        until: Instant,
        current: Arc<dyn Fn() -> bool + Send + Sync>,
        admission: source_reads::Admission,
    ) -> Self {
        Self {
            until: Some(until),
            current,
            admission,
            share_origin: None,
            idle: None,
            byte_results: None,
            relayed: false,
            hold: None,
        }
    }

    /// The same control, holding the blocks it reads for `holder` (`BlockCopies::release` lets them go).
    pub fn holding(mut self, holder: &str) -> Self {
        self.hold = Some(holder.to_owned());
        self
    }

    /// The same control for a relay: the bytes go to a reader that hands them on and tells its own deliveries, so this call counts
    /// none (`read_range_into`).
    pub fn relayed(mut self) -> Self {
        self.relayed = true;
        self
    }

    /// The same control with `idle` as the longest one store socket read or write may wait for progress (DATA
    /// `transfer.idle_seconds` when none is given).
    pub fn with_idle(mut self, idle: Duration) -> Self {
        self.idle = Some(idle);
        self
    }

    /// The idle bound of this call's store requests.
    pub fn idle(&self) -> Duration {
        self.idle.unwrap_or_else(settings::idle)
    }

    /// The byte check every port asks before it sends a request.
    pub fn admission(&self) -> &source_reads::Admission {
        &self.admission
    }

    /// The same control, its byte check also counting every byte for the account `tally` belongs to (`usage.rs`).
    pub fn counting(mut self, tally: Arc<usage::Tally>) -> Self {
        self.admission = self.admission.counting(tally);
        self
    }

    /// The address a share opens at. Without it a share is refused: an address no one serves is never answered.
    pub fn with_share_origin(mut self, origin: &str) -> Self {
        self.share_origin = Some(origin.trim_end_matches('/').to_owned());
        self
    }
    /// Raw spans are written as files in `folder` under the run's own folder `root` (the folder the engine reads a
    /// session's byte results from), each named relative to `root` in the answer, which `answer_now` gives as soon as the span's
    /// first bytes are in its file, while the rest are still being written.
    pub fn with_byte_results(mut self, root: PathBuf, folder: &str, answer_now: Arc<dyn Fn(&Value) + Send + Sync>) -> Self {
        self.byte_results = Some(ByteResults { root, folder: folder.to_owned(), answer_now });
        self
    }
    /// The call may take its next step: its time has not ended and its caller is still current. Each refusal names which of the
    /// two stopped it, so the answer says "the call ran out of its time" or "its caller went away", not that the rows did not answer.
    fn check(&self) -> Result<(), Error> {
        if self.until.is_some_and(|until| Instant::now() >= until) {
            return Err(Error::Unavailable(crate::cause!(condition: account_files_call_time_ended)));
        }
        if !(self.current)() {
            return Err(Error::Unavailable(crate::cause!(condition: account_files_caller_gone)));
        }
        Ok(())
    }
    fn timeout(&self, maximum: Duration) -> Result<Duration, ObjectError> {
        self.check()
            .map_err(|error| ObjectError::Unavailable("account files call stopped".into(), error.cause()))?;
        let remaining = self.until.map_or(maximum, |until| {
            until.saturating_duration_since(Instant::now()).min(maximum)
        });
        if remaining.is_zero() {
            return Err(ObjectError::Unavailable(
                "account files call stopped".into(),
             crate::cause!()));
        }
        Ok(remaining)
    }
}

pub const FILES: &str = "@namespace/files";
pub const SPANS: &str = "@namespace/spans";
pub const CHUNKS: &str = "@namespace/chunks";
pub const ALIASES: &str = "@namespace/aliases";
pub const ORIGINS: &str = "@namespace/origins";
pub const FILE_SHARES: &str = "@namespace/file-shares";
/// The most files one share names (`share_files`): a share row holds the facts of each, read on every request of the share.
pub const MOST_SHARE_ITEMS: usize = 2000;

/// How many reads of one window the store has shown it takes together: unbounded until it refuses a read for load (HTTP 429 or 503),
/// then half of what was in flight, and one more for each window that ran at it without a refusal (`read_pieces`).
static IN_FLIGHT_CEILING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(usize::MAX);
pub const UPLOADS: &str = "@namespace/uploads";
pub const HOME: &str = "@namespace/home";
/// The account's own usage counts, one row per UTC day (`usage.rs`).
pub const USAGE: &str = "@namespace/usage";
/// Each process's own reads from the byte store and deliveries for the account, one row per process (`usage.rs`).
pub const READERS: &str = "@namespace/readers";
/// Files deleted for good, noted for the byte release (`release.rs`): id = file identity.
pub const RELEASE_NOTED: &str = "@account-files/release/noted";
/// Stored objects waiting to be removed (`release.rs`): id = `release::row_id(origin, key)`.
pub const RELEASE_WAITING: &str = "@account-files/release/waiting";
/// Stored objects removed: the record of storage given back (`release.rs`), the same id.
pub const RELEASE_DONE: &str = "@account-files/release/done";
/// What was worked out about a file (`results.rs`): one scope per file identity, id = the result's kind.
pub const RESULTS: &str = "@account-files/results/";
/// The same results by kind (`results.rs`): one scope per kind, id = the file identity it is kept under.
pub const RESULTS_BY_KIND: &str = "@account-files/result-kinds/";

/// The `kind` of each record (record store's `kind_field`), which the declared totals group by.
pub const NAME_KIND: &str = "namespace-name";
pub const FOLDER_KIND: &str = "namespace-folder";
pub const FILE_KIND: &str = "namespace-file";
pub const SPANS_KIND: &str = "namespace-spans";
pub const CHUNK_KIND: &str = "namespace-chunk";
pub const ALIAS_KIND: &str = "namespace-alias";
pub const ORIGIN_KIND: &str = "namespace-origin";
pub const UPLOAD_KIND: &str = "namespace-upload";
pub const FILE_SHARE_KIND: &str = "namespace-file-share";
/// Where the person's share route answers (`SHARE_ROUTE`, id `SHARE_ROUTE_ID`): `{kind, origin}`, written by the route itself when it
/// starts (`serve-shares` with settings `share.origin`), read by `share_file` when its own settings name no origin, so the files run
/// on any computer makes links that open where the person's route actually runs, and no settings file carries a person's address.
pub const SHARE_ROUTE: &str = "@namespace/share-route";
pub const SHARE_ROUTE_ID: &str = "origin";
pub const SHARE_ROUTE_KIND: &str = "namespace-share-route";
/// The person's own look (`LOOK`, id `LOOK_ID`): `{kind, look}`, where `look` has the shape of settings `site` (`name`, `theme`
/// {data_theme, scheme, theme_color}, `look_css`). Kept by `keep_look`, worn by every share page the person's route draws, so a share
/// carries the sharer's name and look from their own rows and never the look of whoever runs the computer.
pub const LOOK: &str = "@namespace/look";
pub const LOOK_ID: &str = "look";
pub const LOOK_KIND: &str = "namespace-look";
/// The most bytes a kept look may hold (its look_css is the largest part).
pub const MOST_LOOK_BYTES: usize = 256 * 1024;
pub const SET_ASIDE_KIND: &str = "namespace-set-aside";
pub const HOME_KIND: &str = "namespace-home";
pub const USAGE_KIND: &str = "namespace-usage-day";
pub const READER_KIND: &str = "namespace-reader";
pub const RELEASE_NOTED_KIND: &str = "files-release-noted";
pub const RELEASE_KEY_KIND: &str = "files-release-key";
pub const RELEASED_KIND: &str = "files-released";
pub const RESULT_KIND: &str = "files-result";
pub const RESULT_INDEX_KIND: &str = "files-result-index";

/// One tree of names: the scope roots of its names and its child folders (one scope per folder, the folder's full
/// path appended), the kind its name records carry, and the field of a file record that lists its names there (what
/// keeps the file: `names` for the person's names, `set_aside` for names set aside, so the byte release (`release.rs`,
/// the old byte release's list of what keeps a file, ports/account-files-byte-release.json) reads them in its one
/// record).
pub struct Tree {
    names: &'static str,
    folders: &'static str,
    name_kind: &'static str,
    listed_in: &'static str,
}
impl Tree {
    /// The names scope of a folder.
    pub fn names(&self, folder: &str) -> String {
        format!("{}{folder}", self.names)
    }
    /// The child-folders scope of a folder.
    pub fn folders(&self, folder: &str) -> String {
        format!("{}{folder}", self.folders)
    }
}
/// The person's names.
pub const LIVE: Tree = Tree {
    names: "@namespace/names",
    folders: "@namespace/folders",
    name_kind: NAME_KIND,
    listed_in: "names",
};
/// The names set aside, each at the full name it had.
pub const SET_ASIDE: Tree = Tree {
    names: "@namespace/set-aside/names",
    folders: "@namespace/set-aside/folders",
    name_kind: SET_ASIDE_KIND,
    listed_in: "set_aside",
};

/// The contract's bounds (the Worker's `file-tools.mjs` and `account_files.mjs`).
pub const DEFAULT_LIST_LIMIT: usize = 200;
pub const READ_MAX_BYTES: u64 = 262_144;
pub const READ_DEFAULT_BYTES: u64 = 65_536;
pub const VIEW_TEXT_BYTES: u64 = 65_536;
pub const PICTURE_MAX_BYTES: u64 = 3 * 1024 * 1024;
pub const NAMES_SHOWN: usize = 20;
pub const WRITE_MAX_BYTES: usize = 16 * 1024 * 1024;
/// How many of its names a file record lists (`names`). The name records own every name; a file's list is the reverse
/// index `find_file` shows (at most `NAMES_SHOWN`) and a move keeps current. Without a bound a content many names share
/// (the empty file, a licence copied into every codebase) would rewrite an ever larger record for each new name. The
/// largest list the hosted Worker kept was 145 names.
pub const NAMES_LISTED: usize = 256;

/// Refuse with a conflict unless the name is the version the caller read: `expected` 0 is "not there" (a removed name's own
/// version is then the one written at), any other number is that version of a name that is there. No expectation, no check.
fn expect_name_version(expected: Option<i64>, version: i64, there: bool) -> Answer<()> {
    match expected {
        Some(0) if there => Err(AccountFilesError::Records(crate::cause!(Error::Conflict), crate::cause!())),
        Some(asked) if asked != 0 && (!there || asked != version) => Err(AccountFilesError::Records(crate::cause!(Error::Conflict), crate::cause!())),
        _ => Ok(()),
    }
}

/// The names scope of a folder.
pub fn names_scope(folder: &str) -> String {
    LIVE.names(folder)
}
/// The child-folders scope of a folder.
pub fn folders_scope(folder: &str) -> String {
    LIVE.folders(folder)
}
/// The folder a name or folder sits in (`/` for a top-level one).
pub fn parent(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) | None => "/",
        Some(at) => &path[..at],
    }
}
/// How a write names its file, from the call's input: `name_once` true (a Files name set once, `write::Naming::Once`), or
/// `expected_version` (the version the caller read, `write::Naming::At`); never both.
fn naming(input: &Value) -> Answer<write::Naming> {
    let expected = input.get("expected_version").map(|version| {
        version.as_i64().ok_or(AccountFilesError::Invalid("expected_version is a whole number", crate::cause!()))
    });
    let once = match input.get("name_once") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        _ => return Err(AccountFilesError::Invalid("name_once must be a boolean", crate::cause!())),
    };
    match (once, expected.transpose()?) {
        (true, Some(_)) => Err(AccountFilesError::Invalid("name_once and expected_version are not asked together", crate::cause!())),
        (true, None) => Ok(write::Naming::Once),
        (false, expected) => Ok(write::Naming::At(expected)),
    }
}

/// `name` with the identity's first 8 hex before its ending (`/{day}/{stem}-<8 hex>{ending}`): the Files name of a file whose
/// plain name (`/{YYYY-MM-DD}/{original file name}`) other bytes already hold on the same day (the Files naming rule, Dec 1 2026). Names are
/// set once, so a clash never replaces the name that is there.
pub fn name_with_identity(name: &str, identity: &str) -> String {
    let original = name.rsplit('/').next().unwrap_or_default();
    let (stem, ending) = match original.rfind('.') {
        Some(at) if at > 0 => original.split_at(at),
        _ => (original, ""),
    };
    let hex = identity.split_once(':').map_or(identity, |(_, hex)| hex);
    let folder = parent(name);
    let joiner = if folder == "/" { "" } else { "/" };
    format!("{folder}{joiner}{stem}-{}{ending}", &hex[..hex.len().min(8)])
}
/// A folder as the contract names it: absolute, no trailing slash except the root.
pub fn folder_name(folder: &str) -> String {
    let trimmed = folder.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".into()
    } else if trimmed.starts_with('/') {
        trimmed.into()
    } else {
        format!("/{trimmed}")
    }
}

/// Why an account's files call did not answer.
#[derive(Debug)]
pub enum AccountFilesError {
    /// No file with that name or identity (the contract's 404).
    NotFound(crate::refusal_cause::Cause),
    /// The call's input is outside the contract (the contract's 400).
    Invalid(&'static str, crate::refusal_cause::Cause),
    /// A finish asked for an identity its bytes do not have, so nothing was kept (the contract's 409). Carries the identity
    /// and the byte length the bytes do have, which the refusal names to its caller (`detail`).
    IdentityMismatch(String, u64, crate::refusal_cause::Cause),
    Records(Error, crate::refusal_cause::Cause),
    Objects(ObjectError, crate::refusal_cause::Cause),
}
impl AccountFilesError {
    /// Wrapped failures retain their producer's identity through file routes.
    pub fn cause(&self) -> crate::refusal_cause::Cause { self.cause_ref().clone() }
    /// The same original cause, borrowed for standard error-source chains.
    pub fn cause_ref(&self) -> &crate::refusal_cause::Cause {
        match self {
            Self::NotFound(cause) | Self::Invalid(_, cause) | Self::IdentityMismatch(_, _, cause) => cause,
            Self::Records(error, _) => error.cause_ref(),
            Self::Objects(error, _) => error.cause_ref(),
        }
    }
}
crate::impl_caused!(AccountFilesError);

impl fmt::Display for AccountFilesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(_) => f.write_str("No file with that name or identity is in your files."),
            Self::Invalid(why, _) => f.write_str(why),
            Self::IdentityMismatch(..) => f.write_str("The bytes are not the file you asked for, so nothing was kept."),
            Self::Records(error, _) => write!(f, "{error}"),
            Self::Objects(error, _) => write!(f, "{error}"),
        }
    }
}
impl std::error::Error for AccountFilesError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { Some(self.cause_ref()) }
}
impl From<Error> for AccountFilesError {
    fn from(error: Error) -> Self {
        { let cause = error.cause(); Self::Records(error, cause) }
    }
}
impl From<ObjectError> for AccountFilesError {
    fn from(error: ObjectError) -> Self {
        { let cause = error.cause(); Self::Objects(error, cause) }
    }
}
type Answer<T> = Result<T, AccountFilesError>;

/// A whole immutable file delivered through the account files' bounded byte reader. The caller owns the sink's
/// private placement and publication; an error never proves or publishes an earlier partial delivery.
#[derive(Debug, PartialEq, Eq)]
pub struct StreamedFile {
    pub byte_length: u64,
    pub identity: String,
}

/// Whether a read answer holds the file to its end, said in the answer itself: `truncated` is true when bytes are left
/// after it, and then `next_offset` is where the next read starts. `byte_length` is the whole file's. Nov 21 2026: a read
/// of a picture whose answer fit only the first 23,787 bytes (the caller's envelope, `fits`) was taken for the whole file,
/// and the pictures came back with black bottoms.
fn mark_partial(answer: &mut Value, size: u64, offset: u64, returned: u64) {
    let end = offset.saturating_add(returned);
    answer["truncated"] = json!(end < size);
    if end < size {
        answer["next_offset"] = json!(end);
    }
}

/// The exact metadata and encoded content length of the base64 form of a bounded read. The read checks the actual
/// UTF-8 form after fetching and falls back to base64 when text escaping would exceed the same bound. Reserving the
/// recent-use word here keeps its later optional `recent_use_not_kept` field inside the transport bound too.
fn read_file_candidate(
    identity: &str,
    media_type: &str,
    size: u64,
    offset: u64,
    length: u64,
    reserve_warning: bool,
) -> Value {
    let encoded_length = usize::try_from(length).unwrap_or(0).div_ceil(3) * 4;
    let mut candidate = json!({
        "identity": identity,
        "media_type": media_type,
        "byte_length": size,
        "offset": offset,
        "bytes_returned": length,
        "encoding": "base64",
        "content": "A".repeat(encoded_length),
    });
    mark_partial(&mut candidate, size, offset, length);
    if reserve_warning {
        let reserve = settings::settings().read.response_metadata_reserve_bytes;
        candidate["recent_use_not_kept"] = json!("x".repeat(reserve));
    }
    candidate
}

/// One file, resolved from a name or an identity.
struct Found {
    /// The name asked for, when the call named one.
    name: Option<String>,
    file: Record,
}

/// The account files of one account.
pub struct AccountFiles {
    pub store: Store,
    account: String,
    objects: Box<dyn Objects>,
    /// The copies of Files bytes this computer keeps (`block_copies.rs`), when the state folder has them.
    copies: Option<Arc<block_copies::BlockCopies>>,
    /// When a paged call (a carry of names) stops taking steps and answers where to resume.
    until: Option<Instant>,
    control: CallControl,
    /// The account files' own binding tied to the account (`bind::tie` of `bind::binding_in`), when the account routes know it: new
    /// bytes then go only to a loopback store or to a store whose origin names exactly this binding. An account's files
    /// opened with no folder (an operator tool on a store file it was pointed at) is not held to it.
    home: Option<String>,
    /// The time in Unix milliseconds the byte release reads (`release.rs`): when a file was noted, a release row
    /// queued, claimed and released, and when a write began. The system clock unless a test sets one (`with_clock`).
    clock: Clock,
}

/// A clock in Unix milliseconds.
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;
fn system_ms() -> Clock {
    Arc::new(|| u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0))
}

impl AccountFiles {
    /// Read time from `clock` (tests of the byte release's claim and write-race windows).
    pub fn with_clock(mut self, clock: Clock) -> Self {
        self.clock = clock;
        self
    }
    fn now_ms(&self) -> u64 {
        (self.clock)()
    }

    /// The account files of `account` in `store`, reaching its bytes through the account's own origin records, signed
    /// through the secrets `vault`.
    pub fn open(store: Store, account: &str, vault: Box<dyn Secrets>) -> Answer<Self> {
        let origins = Self::origins_in(&store)?;
        Self::open_with_origins(store, account, vault, origins)
    }

    /// The account's byte stores, as its `@namespace/origins` records hold them.
    pub fn origins_in(store: &Store) -> Answer<Vec<(String, Origin)>> {
        let page = store.list_page(ORIGINS, "", MAX_PAGE_ITEMS)?;
        Ok(page
            .items
            .into_iter()
            .map(|record| {
                let origin: Origin = serde_json::from_value(record.value)
                    .map_err(|_| Error::Invalid("invalid origin record", crate::cause!()))?;
                Ok((record.id, origin))
            })
            .collect::<Result<Vec<_>, Error>>()?)
    }

    /// `open` with the account's origins already read (`origins_in`).
    pub fn open_with_origins(store: Store, account: &str, vault: Box<dyn Secrets>, origins: Vec<(String, Origin)>) -> Answer<Self> {
        let objects = S3Objects::new(origins, vault)?;
        Ok(Self {
            store,
            account: account.into(),
            objects: Box::new(objects),
            copies: None,
            until: None,
            control: CallControl::default(),
            home: None,
            clock: system_ms(),
        })
    }

    /// The account files with a given byte port (tests and simulations).
    pub fn with_objects(store: Store, account: &str, objects: Box<dyn Objects>) -> Self {
        Self {
            store,
            account: account.into(),
            objects,
            copies: None,
            until: None,
            control: CallControl::default(),
            home: None,
            clock: system_ms(),
        }
    }

    /// Apply one caller-owned control to all record and byte boundaries. The
    /// same control carries current rights, deadline, byte check and shares.
    pub fn with_control(mut self, control: CallControl) -> Self {
        self.until = control.until;
        self.control = control;
        self.objects.set_control(self.control.clone());
        self
    }

    /// Hold new bytes to the account files binding `identity` (`bind::tie`): a store that is not on this computer's
    /// loopback takes them only when its origin names exactly this binding.
    pub fn at_home(mut self, identity: String) -> Self {
        self.home = Some(identity);
        self
    }

    /// Paged calls stop taking steps at `until` and answer where to resume, so a call ends inside its caller's time.
    pub fn until(mut self, until: Instant) -> Self {
        self.until = Some(until);
        self.control.until = Some(until);
        self.objects.set_control(self.control.clone());
        self
    }

    /// Use the caller's current authorization/cancellation witness at each
    /// physical effect. Existing completed steps remain completed; an object
    /// PUT already accepted by its store cannot be undone by this checker.
    pub fn while_current(mut self, current: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        self.control.current = current;
        self.objects.set_control(self.control.clone());
        self
    }

    /// Reuse the caller's share address.
    pub fn with_share_origin(mut self, origin: &str) -> Self {
        self.control.share_origin = Some(origin.trim_end_matches('/').to_owned());
        self.objects.set_control(self.control.clone());
        self
    }

    fn check_current(&self) -> Answer<()> {
        Ok(self.control.check()?)
    }

    /// One change to a row, made only while the caller is still current. There is no second store or
    /// rollback claim for earlier independent account files steps.
    fn mutate(&mut self, resource: &str, input: Mutation) -> Answer<crate::store::Change> {
        self.control.check()?;
        Ok(self.store.mutate(resource, input)?)
    }

    /// Many changes in one transaction, all or none (`Rows::mutate_many`), made only while the caller is still current.
    fn mutate_many(&mut self, changes: &[(String, Mutation)]) -> Answer<Vec<crate::store::Change>> {
        self.control.check()?;
        Ok(self.store.mutate_many(changes)?)
    }

    fn get(&self, resource: &str, id: &str) -> Answer<Option<Record>> {
        Ok(self.store.get(resource, id)?.record)
    }

    /// The record at `id` and the version a write there must name: a name or folder carried away leaves a tombstone,
    /// so writing the id again names the tombstone's version, not 0.
    fn held(&self, resource: &str, id: &str) -> Answer<(i64, Option<Record>)> {
        Ok(self.store.held_record_with_version(resource, id)?)
    }

    /// The file a name or identity points at (an alias is followed once).
    fn resolve(&self, name_or_identity: &str) -> Answer<Found> {
        self.resolve_many(&[name_or_identity])?.pop().ok_or(crate::cause!(AccountFilesError::NotFound))
    }

    /// The file each name or identity points at, in the order asked (an alias is followed once). The lookups go level by level for all
    /// of them at once: each folder's names in one read, the identities in one read of the files, the aliases still missing in one
    /// read, and the files they name in one more. Any name or identity with no file refuses the whole call with NotFound.
    fn resolve_many(&self, names_or_identities: &[&str]) -> Answer<Vec<Found>> {
        let mut named: Vec<Option<String>> = vec![None; names_or_identities.len()];
        let mut identities: Vec<String> = names_or_identities.iter().map(|item| (*item).to_owned()).collect();
        let mut by_folder: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        for (at, item) in names_or_identities.iter().enumerate().filter(|(_, item)| item.starts_with('/')) {
            by_folder.entry(names_scope(parent(item))).or_default().push(at);
        }
        for (scope, at) in &by_folder {
            let ids: Vec<&str> = at.iter().map(|&n| names_or_identities[n]).collect();
            for (&n, record) in at.iter().zip(self.store.get_many(scope, &ids)?) {
                let entry = record.ok_or(crate::cause!(AccountFilesError::NotFound))?;
                let file = text(&entry.value, "file").ok_or(crate::cause!(AccountFilesError::NotFound))?;
                named[n] = Some(names_or_identities[n].to_owned());
                identities[n] = file.to_owned();
            }
        }
        let wanted: Vec<String> = identities.iter().cloned().collect::<BTreeSet<_>>().into_iter().collect();
        let mut files: BTreeMap<String, Record> = BTreeMap::new();
        for (id, record) in wanted.iter().zip(self.store.get_many(FILES, &refs(&wanted))?) {
            if let Some(record) = record {
                files.insert(id.clone(), record);
            }
        }
        let missing: Vec<String> = wanted.iter().filter(|id| !files.contains_key(*id)).cloned().collect();
        let mut targets: BTreeMap<String, String> = BTreeMap::new();
        if !missing.is_empty() {
            for (id, alias) in missing.iter().zip(self.store.get_many(ALIASES, &refs(&missing))?) {
                let alias = alias.ok_or(crate::cause!(AccountFilesError::NotFound))?;
                targets.insert(id.clone(), text(&alias.value, "identity").ok_or(crate::cause!(AccountFilesError::NotFound))?.to_owned());
            }
            let aimed: Vec<String> = targets.values().cloned().collect::<BTreeSet<_>>().into_iter().collect();
            for (id, record) in aimed.iter().zip(self.store.get_many(FILES, &refs(&aimed))?) {
                if let Some(record) = record {
                    files.insert(id.clone(), record);
                }
            }
        }
        identities.iter().zip(named).map(|(identity, name)| {
            let file = match targets.get(identity) {
                Some(target) => files.get(target),
                None => files.get(identity),
            };
            Ok(Found { name, file: file.ok_or(crate::cause!(AccountFilesError::NotFound))?.clone() })
        }).collect()
    }

    /// `list_files`: one page of a folder's names, and on the first page its child folders. With `device`, each name says
    /// whether that device keeps it (`kept`, by its pin rules).
    pub fn list_files(
        &self,
        folder: Option<&str>,
        after: Option<&str>,
        limit: Option<usize>,
        device: Option<&str>,
    ) -> Answer<Value> {
        let mut listed = self.list_tree(&LIVE, folder, after, limit)?;
        if let Some(names) = listed.get_mut("names").and_then(Value::as_array_mut) {
            self.mark_kept(device, names)?;
        }
        Ok(listed)
    }

    /// A page of file paths across a whole folder, without visiting its individual child folders.
    fn list_files_recursively(
        &self, folder: Option<&str>, after: Option<&str>, limit: Option<usize>, device: Option<&str>,
    ) -> Answer<Value> {
        let folder = folder_name(folder.unwrap_or("/"));
        let page = self.store.names_under(&folder, after.unwrap_or(""), limit.unwrap_or(DEFAULT_LIST_LIMIT), &[])?;
        let mut names = self.name_rows(&page.items)?;
        self.mark_kept(device, &mut names)?;
        Ok(json!({"collection": folder, "names": names, "next_after": page.next}))
    }

    /// A page of live paths under a folder that hold every asked word in any order.
    fn search_files(&self, folder: Option<&str>, question: &str, after: Option<&str>, limit: Option<u64>) -> Answer<Value> {
        let folder = folder_name(folder.unwrap_or("/"));
        let (question, terms, limit) = Self::file_search_input(account_routes::AccountFilesDoor::shipped().ok_or(crate::cause!(Error::Unavailable))?.file_search(), question, limit)?;
        let (results, next) = if terms.is_empty() {
            (Vec::new(), None)
        } else {
            let page = self.store.names_under(&folder, after.unwrap_or(""), limit, &terms)?;
            (self.name_rows(&page.items)?, page.next)
        };
        Ok(json!({"collection": folder, "question": question, "terms": terms, "results": results, "next_after": next}))
    }

    /// One page of a folder's names in `tree`, and on the first page its child folders.
    fn list_tree(
        &self,
        tree: &Tree,
        folder: Option<&str>,
        after: Option<&str>,
        limit: Option<usize>,
    ) -> Answer<Value> {
        let folder = folder_name(folder.unwrap_or("/"));
        let after = after.unwrap_or("");
        let limit = limit.unwrap_or(DEFAULT_LIST_LIMIT).clamp(1, MAX_PAGE_ITEMS);
        let page = self
            .store
            .list_page(&tree.names(&folder), after, limit)?;
        let names = self.name_rows(&page.items)?;
        let (folders, revisions) = if after.is_empty() {
            self.child_folders(tree, &folder)?
        } else {
            (Vec::new(), Map::new())
        };
        let folder_items = self.folder_items(&tree.folders(&folder), &folders)?;
        Ok(json!({
            "collection": folder,
            "names": names,
            "next_after": page.next,
            "folders": folders,
            "folder_revisions": revisions,
            "folder_items": folder_items,
        }))
    }

    /// The contract's rows of name records: each name's facts, its file's media type, and the file's other names.
    fn name_rows(&self, records: &[Record]) -> Answer<Vec<Value>> {
        // The page's files, read in one batch.
        let identities: Vec<&str> = records
            .iter()
            .filter_map(|record| text(&record.value, "file"))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let files = self.store.get_many(FILES, &identities)?;
        let files: Vec<(&str, Record)> = identities
            .into_iter()
            .zip(files)
            .filter_map(|(id, file)| file.map(|file| (id, file)))
            .collect();
        Ok(records
            .iter()
            .map(|record| {
                let value = &record.value;
                let file = text(value, "file")
                    .and_then(|id| files.iter().find(|(file, _)| *file == id))
                    .map(|(_, file)| file);
                let mut row = Map::new();
                row.insert("name".into(), json!(record.id));
                folder::stable_fields(record, &mut row);
                for field in ["identity", "byte_length", "modified_at_ms", "named_at"] {
                    row.insert(
                        field.into(),
                        value.get(field).cloned().unwrap_or(Value::Null),
                    );
                }
                let stored = match (value.get("identity"), file) {
                    (Some(Value::Null) | None, _) => Value::Null,
                    (_, found) => json!(found.is_some()),
                };
                row.insert("stored".into(), stored);
                row.insert(
                    "media_type".into(),
                    file.and_then(|file| file.value.get("media_type").cloned())
                        .unwrap_or(Value::Null),
                );
                if let Some(others) = file
                    .and_then(|file| file.value.get("names"))
                    .and_then(Value::as_array)
                {
                    let also: Vec<&Value> = others
                        .iter()
                        .filter(|other| other.as_str() != Some(record.id.as_str()))
                        .collect();
                    if !also.is_empty() {
                        row.insert("also_named".into(), json!(also.len()));
                        row.insert(
                            "also_at".into(),
                            json!(also.iter().take(3).collect::<Vec<_>>()),
                        );
                    }
                }
                Value::Object(row)
            })
            .collect())
    }

    /// A folder's child folders in `tree` (at most one page of 1000), each with its revision: the newest change stamp
    /// of the names directly in it.
    fn child_folders(
        &self,
        tree: &Tree,
        folder: &str,
    ) -> Answer<(Vec<String>, Map<String, Value>)> {
        let (folders, _) =
            self.store
                .ids(&tree.folders(folder), None, MAX_PAGE_ITEMS)?;
        // Every child's revision in one read (Rows::stamps), never one round trip per child.
        let scopes: Vec<String> = folders.iter().map(|child| tree.names(child)).collect();
        let stamps = self.store.stamps(&scopes.iter().map(String::as_str).collect::<Vec<_>>())?;
        let revisions: Map<String, Value> = folders.iter().zip(stamps).map(|(child, stamp)| (child.clone(), json!(format!("folder:{stamp}")))).collect();
        Ok((folders, revisions))
    }

    /// `find_file`: one file by its full name or its identity (or an alias identity).
    pub fn find_file(&self, name_or_identity: &str) -> Answer<Value> {
        if name_or_identity.is_empty() {
            return Err(AccountFilesError::Invalid("name_or_identity is required", crate::cause!()));
        }
        let found = self.resolve(name_or_identity)?;
        Ok(file_row(&found.file))
    }

    /// `search`: the files whose names hold every asked word, best first (old trillion src/search.mjs:1364
    /// `words-in-names`, its `file-names` lane, finished as src/search.mjs:1750 `finish` describes a found file).
    /// The record store word index proposes the files (every text of a file record, its `names` among them, indexed at write
    /// time); a file is kept when every asked word starts a word of the last part of one of its names, and that name
    /// is the one shown. Each result carries the read that opens it (`find_file` by that name). Dropped from the old
    /// lane: its in-memory name view and the table scan past it (the index replaces both), and `open_url` (these routes
    /// has no address of the page that would open it; the result's `address` is the call that does).
    pub fn search(&self, question: &str, limit: Option<u64>) -> Answer<Value> {
        let door = account_routes::AccountFilesDoor::shipped().ok_or(crate::cause!(Error::Unavailable))?;
        let asked = door.file_search();
        let (question, terms, limit) = Self::file_search_input(asked, question, limit)?;
        let mut held: BTreeMap<String, Record> = BTreeMap::new();
        let mut results = Vec::new();
        if !terms.is_empty() {
            let mut ids = Vec::new();
            for record in self.store.search(&terms, asked.word_hits)? {
                ids.push(record.id.clone());
                held.insert(record.id.clone(), record);
            }
            for id in ids {
                if results.len() >= limit {
                    break;
                }
                let Some(file) = held.get(&id) else { continue };
                let names = file
                    .value
                    .get("names")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                // A path is read whole: the folders a file sits in are words a person asks by ("voice" for /Voice/x.wav).
                let Some(path) = names.iter().filter_map(Value::as_str).find(|name| words::holds_every(name, &terms)) else {
                    continue;
                };
                let name = path.rsplit('/').next().unwrap_or(path);
                let rank = results.len() + 1;
                let score = asked.rank / (asked.k + rank as f64);
                results.push(json!({
                    "id": format!("{}{}", asked.key_prefix, file.id),
                    "source": asked.source,
                    "identity": file.id,
                    "name": name,
                    "path": path,
                    "title": name,
                    "media_type": file.value.get("media_type"),
                    "byte_length": file.value.get("byte_length"),
                    "found_in": [asked.place],
                    "places": [{"place": asked.place, "said": null}],
                    "said": null,
                    "address": {"resource": door.resource(), "operation": asked.open, "input": {"name_or_identity": path}},
                    "score": (score * 1e5).round() / 1e5,
                }));
            }
        }
        Ok(
            json!({"question": question, "terms": terms, "results": results, "unavailable": [], "pending": []}),
        )
    }

    fn file_search_input(asked: &account_routes::FileSearch, question: &str, limit: Option<u64>) -> Answer<(String, Vec<String>, usize)> {
        let limit = match limit {
            None => asked.limit,
            Some(limit) => usize::try_from(limit)
                .ok()
                .filter(|limit| (1..=asked.most).contains(limit))
                .ok_or(AccountFilesError::Invalid(
                    "limit is a whole number from 1 to the search's most",
                 crate::cause!()))?,
        };
        if question.trim().is_empty() {
            return Err(AccountFilesError::Invalid("question is required", crate::cause!()));
        }
        let (question, terms) = words::terms(question, asked.question_chars, asked.min_word_length);
        Ok((question, terms, limit))
    }

    /// `files_summary`: the account files' totals, one read of the account's declared totals.
    pub fn files_summary(&self) -> Answer<Value> {
        let totals = self.store.totals()?;
        let mut by_origin = Map::new();
        let (mut files, mut bytes) = (0i64, 0i64);
        for row in totals.iter().filter(|row| row.total == "namespace-file/origin") {
            let origin = row.group.clone().unwrap_or_default();
            by_origin.insert(origin, json!({ "files": row.count, "bytes": row.sum }));
            files += row.count;
            bytes += row.sum;
        }
        let one = |total: &str| {
            totals
                .iter()
                .filter(|row| row.total == total)
                .fold((0i64, 0i64), |(count, sum), row| {
                    (count + row.count, sum + row.sum)
                })
        };
        let (names, _) = one("namespace-name/all");
        let (chunks, chunk_bytes) = one("namespace-chunk/all");
        let (uploads, upload_bytes) = one("namespace-upload/all");
        Ok(json!({
            "files": files,
            "bytes": bytes,
            "by_origin": by_origin,
            "names": names,
            "uploads_in_progress": uploads,
            "bytes_in_progress": upload_bytes,
            "chunks": chunks,
            "chunk_bytes": chunk_bytes,
        }))
    }

    /// `read_file`: up to 256 KiB of a file from `offset`, read as ranged GETs of the objects that hold those bytes.
    pub fn read_file(
        &self,
        name_or_identity: &str,
        offset: u64,
        length: Option<u64>,
    ) -> Answer<Value> {
        self.read_file_encoded(name_or_identity, offset, length, false)
    }

    fn read_provisional_file(
        &self,
        name: &str,
        upload_id: &str,
        offset: u64,
        requested: Option<u64>,
        base64: bool,
        fits: Option<&dyn Fn(&Value) -> bool>,
    ) -> Answer<Value> {
        write::validate_upload_id(upload_id)?;
        let upload = self
            .get(UPLOADS, upload_id)?
            .ok_or(crate::cause!(AccountFilesError::NotFound))?;
        if text(&upload.value, "name") != Some(name) {
            return Err(crate::cause!(AccountFilesError::NotFound));
        }
        match text(&upload.value, "status").unwrap_or("open") {
            "open" => {}
            "cancelled" => return Err(crate::cause!(AccountFilesError::NotFound)),
            "finished" => {
                let identity = text(&upload.value, "identity").ok_or(crate::cause!(Error::Unavailable))?;
                let found = self.resolve(name)?;
                if found.file.id != identity {
                    return Err(crate::cause!(AccountFilesError::NotFound));
                }
                return self.read_file_encoded_fitting(name, offset, requested, base64, fits);
            }
            _ => return Err(crate::cause!(AccountFilesError::NotFound)),
        }
        write::ensure_name_binding(&upload.value, name)?;
        self.ensure_name_version(&upload.value, name)?;
        let arrived = upload
            .value
            .get("next_offset")
            .and_then(Value::as_u64)
            .ok_or(crate::cause!(Error::Unavailable))?;
        let span_count = upload
            .value
            .get("span_count")
            .and_then(Value::as_u64)
            .ok_or(crate::cause!(Error::Unavailable))?;
        let media_type = text(&upload.value, "media_type").unwrap_or("application/octet-stream");
        let asked = requested.unwrap_or(READ_DEFAULT_BYTES).min(READ_MAX_BYTES);
        let available = arrived.saturating_sub(offset).min(asked);
        let mut length = available;
        if let Some(fits) = fits {
            let mut low = 0u64;
            let mut high = available;
            while low < high {
                let middle = low + (high - low).div_ceil(2);
                let candidate = json!({"upload_id":upload_id,"name":name,"state":"open","length_known":false,
                    "arrived_length":arrived,"total_length":null,"offset":offset,"bytes_returned":middle,
                    "encoding":"base64","content":"x".repeat(middle as usize * 4 / 3 + 8),"retry":offset.saturating_add(middle) < offset.saturating_add(asked)});
                if fits(&candidate) {
                    low = middle;
                } else {
                    high = middle - 1;
                }
            }
            if available > 0 && low == 0 {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            length = low;
        }
        let bytes = if length == 0 {
            Vec::new()
        } else {
            let virtual_file = Record {
                id: upload_id.to_owned(),
                version: upload.version,
                value: json!({
                    "byte_length":arrived,"spans":span_count,"span_layout":paged_spans::APPEND_LAYOUT,"span_set":upload_id,
                    "media_type":media_type
                }),
                changed: upload.changed,
            };
            self.read_range(&virtual_file, offset, length)?
        };
        self.ensure_name_version(&upload.value, name)?;
        let current = self.get(UPLOADS, upload_id)?.ok_or(crate::cause!(Error::Unavailable))?;
        if text(&current.value, "status") != Some("open")
            || text(&current.value, "name") != Some(name)
        {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        let (encoding, content) = match std::str::from_utf8(&bytes) {
            Ok(text) if !base64 && !media_type.starts_with("image/") => ("utf-8", text.to_owned()),
            _ => ("base64", BASE64.encode(&bytes)),
        };
        let answer = json!({"upload_id":upload_id,"name":name,"state":"open","length_known":false,
            "arrived_length":arrived,"total_length":null,"offset":offset,"bytes_returned":bytes.len(),
            "encoding":encoding,"content":content,"retry":offset.saturating_add(bytes.len() as u64) < offset.saturating_add(asked)});
        if fits.is_some_and(|fits| !fits(&answer)) {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        Ok(answer)
    }

    /// An explicit binary encoding keeps a bounded byte window inside its
    /// JSON copier bound even when valid UTF-8 control bytes need 6x escaping.
    fn read_file_encoded(
        &self,
        name_or_identity: &str,
        offset: u64,
        length: Option<u64>,
        base64: bool,
    ) -> Answer<Value> {
        self.read_file_encoded_fitting(name_or_identity, offset, length, base64, None)
    }

    /// A read whose answer must fit the actual transport envelope. It chooses the largest raw prefix whose base64 form
    /// (including the possible `recent_use_not_kept` word) fits, then makes exactly one byte read for that prefix. This
    /// keeps old trillion's `/namespace/contents/read` range contract (`src/file-tools.mjs:130` in the old owner)
    /// while returning fewer bytes when the transport cannot carry the requested window.
    fn read_file_encoded_fitting(
        &self,
        name_or_identity: &str,
        offset: u64,
        length: Option<u64>,
        base64: bool,
        fits: Option<&dyn Fn(&Value) -> bool>,
    ) -> Answer<Value> {
        let found = self.resolve(name_or_identity)?;
        let file = &found.file;
        let size = file
            .value
            .get("byte_length")
            .and_then(Value::as_u64)
            .ok_or(crate::cause!(Error::Unavailable))?;
        let media_type = text(&file.value, "media_type")
            .unwrap_or("application/octet-stream")
            .to_owned();
        let requested = length
            .unwrap_or(READ_DEFAULT_BYTES)
            .min(READ_MAX_BYTES)
            .min(size.saturating_sub(offset));
        let length = if let Some(fits) = fits {
            let reserve_warning = requested > 0 && offset == 0;
            let mut low = 0;
            let mut high = requested;
            while low < high {
                let middle = low + (high - low).div_ceil(2);
                let candidate = read_file_candidate(
                    &file.id,
                    &media_type,
                    size,
                    offset,
                    middle,
                    reserve_warning,
                );
                if fits(&candidate) {
                    low = middle;
                } else {
                    high = middle - 1;
                }
            }
            if requested > 0 && low == 0 {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            low
        } else {
            requested
        };
        let bytes = if length == 0 {
            Vec::new()
        } else {
            self.read_range(file, offset, length)?
        };
        let (mut encoding, mut content) = match std::str::from_utf8(&bytes) {
            Ok(text) if !base64 && !media_type.starts_with("image/") => ("utf-8", text.to_owned()),
            _ => ("base64", BASE64.encode(&bytes)),
        };
        let mut answer = json!({
            "identity": file.id,
            "media_type": media_type,
            "byte_length": size,
            "offset": offset,
            "bytes_returned": bytes.len(),
            "encoding": encoding,
            "content": content,
        });
        mark_partial(&mut answer, size, offset, bytes.len() as u64);
        if let Some(fits) = fits {
            let reserve_warning = requested > 0 && offset == 0;
            let mut fit_answer = answer.clone();
            if reserve_warning {
                let reserve = settings::settings().read.response_metadata_reserve_bytes;
                fit_answer["recent_use_not_kept"] = json!("x".repeat(reserve));
            }
            if !fits(&fit_answer) && encoding == "utf-8" {
                encoding = "base64";
                content = BASE64.encode(&bytes);
                answer["encoding"] = json!(encoding);
                answer["content"] = json!(content);
                fit_answer = answer.clone();
                if reserve_warning {
                    let reserve = settings::settings().read.response_metadata_reserve_bytes;
                    fit_answer["recent_use_not_kept"] = json!("x".repeat(reserve));
                }
            }
            if !fits(&fit_answer) {
                return Err(crate::cause!(Error::Unavailable).into());
            }
        }
        Ok(answer)
    }

    /// `read_file_span`: one span of a file's bytes in one answer, base64, for a transport that carries raw bytes and
    /// so has no door message to fit (the byte route, src/mcp/carried/bytes.rs). `read_file` answers at most what one
    /// door message holds, so a response of several MiB cost hundreds of calls and one connection to the store each;
    /// this makes the one byte read `read_range` makes, a ranged GET per stored object the span crosses. The span is
    /// inside the file (length >= 1) and at most one ranged read (`objects::MAX_RANGE_BYTES`).
    pub fn read_file_span(&self, name_or_identity: &str, offset: u64, length: u64) -> Answer<Value> {
        let (file, size, bytes) = self.span(name_or_identity, offset, length)?;
        Ok(json!({
            "identity": file.id,
            "media_type": text(&file.value, "media_type").unwrap_or("application/octet-stream"),
            "byte_length": size,
            "offset": offset,
            "bytes_returned": bytes.len(),
            "encoding": "base64",
            "content": BASE64.encode(&bytes),
        }))
    }

    /// One span of a file: its record, its size and the span's bytes, read by exactly that range.
    fn span(&self, name_or_identity: &str, offset: u64, length: u64) -> Answer<(Record, u64, Vec<u8>)> {
        let (file, size) = self.span_of(name_or_identity, offset, length)?;
        let bytes = self.read_range(&file, offset, length)?;
        Ok((file, size, bytes))
    }

    /// The file a span is of and its size, once the span is checked to be 1 byte up to one ranged read, inside the file.
    /// Also the first step of `live-namespace serve-reads` (src/serve/reads.rs), which then reads with `read_range_into`.
    pub fn span_of(&self, name_or_identity: &str, offset: u64, length: u64) -> Answer<(Record, u64)> {
        let file = self.span_file(name_or_identity)?;
        let size = file.value.get("byte_length").and_then(Value::as_u64).ok_or(crate::cause!(Error::Unavailable))?;
        if length == 0 || length > objects::MAX_RANGE_BYTES || offset.checked_add(length).is_none_or(|end| end > size) {
            return Err(AccountFilesError::Invalid("the span must be 1 byte up to one ranged read, inside the file", crate::cause!()));
        }
        Ok((file, size))
    }

    /// `read_file_span` with `raw`: the same span written as a file of its bytes (`CallControl::with_byte_results`) as the store sends
    /// them. The answer names the file, `{bytes: {file, total, offset, length, identity}}`, beside the file's facts, and is given as
    /// soon as the first bytes are in it, so a caller through the engine's door is handed them raw (the row's `session.byte_result`)
    /// from the first byte while the rest still come. The file grows to `length`; a read that fails after the answer empties it
    /// (`set_len(0)`), which is how its reader learns the span will not come whole. A read that fails before its first byte removes
    /// the file and its refusal is the answer.
    pub fn read_file_span_raw(&self, name_or_identity: &str, offset: u64, length: u64) -> Answer<Value> {
        let results = self.control.byte_results.clone()
            .ok_or(AccountFilesError::Invalid("a raw span needs a folder for its bytes: this run has none", crate::cause!()))?;
        let (file, size) = self.span_of(name_or_identity, offset, length)?;
        static WRITTEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let name = format!("{}/{}-{}", results.folder, std::process::id(), WRITTEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        let path = results.root.join(&name);
        let kept = path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::File::create(&path));
        let kept = kept.map_err(|_| crate::cause!(Error::Unavailable))?;
        let answer = json!({
            "identity": file.id,
            "media_type": text(&file.value, "media_type").unwrap_or("application/octet-stream"),
            "byte_length": size,
            "bytes": {"file": name, "total": size, "offset": offset, "length": length, "identity": file.id},
        });
        let mut out = AnswerAtFirstByte { file: kept, answer: Some((&answer, results.answer_now.as_ref())) };
        match self.read_range_into(&file, offset, length, &mut out) {
            Ok(()) => Ok(answer),
            Err(error) => {
                let _emptied = if out.answer.is_none() { out.file.set_len(0) } else { std::fs::remove_file(&path) };
                Err(error)
            }
        }
    }

    /// `show_file`: a file's facts and, when the file is small enough, its first text or its picture.
    /// The store objects one file's bytes are kept in, counted by the byte release's own walk (`release.rs` `objects_of`,
    /// with nothing draining): each chunk of a chunked file is one object, a chunk several of its span records name is
    /// counted once, and a whole-file object is one object. `chunks-v1` files give a few large objects; `pages-32k-v1`
    /// files give one object per 32 KiB piece.
    pub fn file_objects(&self, name_or_identity: &str) -> Answer<Value> {
        let found = self.resolve(name_or_identity)?;
        let file = &found.file;
        let (gone, shared) = self.objects_of(file, &BTreeSet::new())?;
        Ok(json!({ "identity": file.id, "layout": text(&file.value, "span_layout"),
            "spans": file.value.get("spans").and_then(Value::as_u64).unwrap_or(0), "objects": gone.len() as u64 + shared }))
    }

    pub fn show_file(&self, name_or_identity: &str) -> Answer<Value> {
        let found = self.resolve(name_or_identity)?;
        let file = &found.file;
        let size = file
            .value
            .get("byte_length")
            .and_then(Value::as_u64)
            .ok_or(crate::cause!(Error::Unavailable))?;
        let media_type = text(&file.value, "media_type")
            .unwrap_or("application/octet-stream")
            .to_owned();
        let first_name = file
            .value
            .get("names")
            .and_then(Value::as_array)
            .and_then(|names| names.first())
            .and_then(Value::as_str);
        let name = found
            .name
            .clone()
            .or(first_name.map(str::to_owned))
            .unwrap_or_else(|| file.id.clone());
        let mut shown = json!({ "name": name, "identity": file.id, "media_type": media_type, "byte_length": size });
        if media_type.starts_with("image/") && size > 0 && size <= PICTURE_MAX_BYTES {
            shown["image"] = json!({ "media_type": media_type, "data": BASE64.encode(self.read_range(file, 0, size)?) });
        } else if is_text(&media_type) && size > 0 {
            let read = size.min(VIEW_TEXT_BYTES);
            let bytes = self.read_range(file, 0, read)?;
            shown["first_text"] = json!({ "text": String::from_utf8_lossy(&bytes), "shown_bytes": bytes.len(), "byte_length": size });
        }
        Ok(shown)
    }

    /// `share_file`: share one immutable file, whole or chunked, as one row of the person's own store (`FILE_SHARES`): the file's facts,
    /// the BLAKE3 of a key made here and answered once, who may do what (`can`) and when it ends. The address answered is
    /// `<origin>/share/<id>/<key>`, which the byte route
    /// (`share_bytes`) serves by range for as long as the person's share stands. No link to the store is made: a provider URL would
    /// outlive the share, and `stop_share` stops the next reader.
    pub fn share_file(&mut self, name_or_identity: &str, seconds: u64) -> Answer<Value> {
        self.share_files(&[(name_or_identity.to_owned(), BTreeMap::new())], None, seconds)
    }

    /// Whether every media file of a share's `items` (each item and each of its forms) may go out: the newest result of one of
    /// the share settings' `may_go_out_kinds` under any of the file's identities says `passed: true` (settings.json `share`).
    /// The verdict is decided once where it is made (the workflow engine's review gate writes `gate-decision`); a share only
    /// reads it, in one batched read per kind however many files the share names. Any other file shares as before.
    fn media_may_go_out(&self, items: &[Value]) -> Answer<()> {
        let share = &settings::settings().share;
        let is_media = |file: &Value| text(file, "media_type").is_some_and(|media_type| share.media_type_starts.iter().any(|start| media_type.starts_with(start.as_str())));
        let mut media: Vec<&str> = Vec::new();
        for item in items {
            let forms = item.get("forms").and_then(Value::as_object).into_iter().flat_map(|forms| forms.values());
            for file in std::iter::once(item).chain(forms) {
                if let Some(identity) = text(file, "identity").filter(|_| is_media(file)) {
                    if !media.contains(&identity) {
                        media.push(identity);
                    }
                }
            }
        }
        // A pass in one kind must not hide a more recent refusal in another kind.
        // Compare the latest result of every configured kind for every identity, retaining batched
        // reads. If two results have the same timestamp, a refusal wins rather than allowing an
        // ambiguous order to publish a file.
        let passed = |record: &Record| record.value.get("value").and_then(|value| value.get("passed")) == Some(&Value::Bool(true));
        let mut newest: Vec<Option<Record>> = (0..media.len()).map(|_| None).collect();
        if !media.is_empty() {
            for kind in &share.may_go_out_kinds {
                for (held, candidate) in newest.iter_mut().zip(self.newest_of_many(&media, kind)?) {
                    if let Some(candidate) = candidate {
                        let replace = match held.as_ref() {
                            None => true,
                            Some(kept) => {
                                let at = text(&candidate.value, "recorded_at");
                                let kept_at = text(&kept.value, "recorded_at");
                                at > kept_at || (at == kept_at && !passed(&candidate) && passed(kept))
                            }
                        };
                        if replace { *held = Some(candidate); }
                    }
                }
            }
        }
        if newest.iter().all(|record| record.as_ref().is_some_and(&passed)) { Ok(()) } else { Err(AccountFilesError::Invalid(settings::word("share_not_checked"), crate::cause!())) }
    }

    /// `share_file` of many files at one address: each item is a file and the files it names as its forms (`{form: file}`, such as a
    /// copy every browser plays or a poster), all of them the person's own; the share's page lists the items in order under `title`.
    /// Every file is resolved before anything is written, so a name that is not there refuses the whole share.
    pub fn share_files(&mut self, asked: &[(String, BTreeMap<String, String>)], title: Option<&str>, seconds: u64) -> Answer<Value> {
        if !(1..=MOST_SHARE_SECONDS).contains(&seconds) {
            return Err(AccountFilesError::Invalid(
                "seconds must be 1 up to 604800 (seven days)",
             crate::cause!()));
        }
        if asked.is_empty() || asked.len() > MOST_SHARE_ITEMS {
            return Err(AccountFilesError::Invalid("a share names 1 up to 2000 files", crate::cause!()));
        }
        if title.is_some_and(|title| title.chars().count() > 200 || title.chars().any(char::is_control)) {
            return Err(AccountFilesError::Invalid("a share's title is at most 200 characters on one line", crate::cause!()));
        }
        let plain_form = |form: &str| !form.is_empty() && form.len() <= 64 && form.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if asked.iter().any(|(_, forms)| forms.len() > 16 || forms.keys().any(|form| !plain_form(form))) {
            return Err(AccountFilesError::Invalid("an item has at most 16 forms, each named with letters, digits, - or _", crate::cause!()));
        }
        let mut every: Vec<&str> = Vec::with_capacity(asked.len());
        for (name_or_identity, forms) in asked {
            every.push(name_or_identity);
            every.extend(forms.values().map(String::as_str));
        }
        let found = self.resolve_many(&every)?;
        let mut found = found.iter();
        let mut items = Vec::with_capacity(asked.len());
        for (_, forms) in asked {
            let mut item = shared_facts(found.next().ok_or(crate::cause!(Error::Unavailable))?)?;
            let mut kept = serde_json::Map::new();
            for (form, _) in forms {
                kept.insert(form.clone(), shared_facts(found.next().ok_or(crate::cause!(Error::Unavailable))?)?);
            }
            if !kept.is_empty() {
                item["forms"] = Value::Object(kept);
            }
            items.push(item);
        }
        self.media_may_go_out(&items)?;
        let first = items[0].clone();
        let origin = match self.control.share_origin.clone() {
            Some(origin) => origin,
            None => self.get(SHARE_ROUTE, SHARE_ROUTE_ID)?
                .and_then(|row| text(&row.value, "origin").filter(|origin| origin.starts_with("https://")).map(|origin| origin.trim_end_matches('/').to_owned()))
                .ok_or(AccountFilesError::Invalid("a share needs the address it opens at: no share route of this person has started (serve-shares with share.origin), and settings.json names no share.origin", crate::cause!()))?,
        };
        self.check_current()?;
        let random = ring::rand::SystemRandom::new();
        let mut id_bytes = [0u8; 16];
        let mut key_bytes = [0u8; 32];
        ring::rand::SecureRandom::fill(&random, &mut id_bytes).map_err(|_| crate::cause!(Error::Unavailable))?;
        ring::rand::SecureRandom::fill(&random, &mut key_bytes).map_err(|_| crate::cause!(Error::Unavailable))?;
        let id: String = id_bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let key = format!("shr_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key_bytes));
        let made = chrono::Utc::now();
        let at = |time: chrono::DateTime<chrono::Utc>| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let expires_at = made + chrono::Duration::seconds(seconds as i64);
        let mut value = json!({
            "kind": FILE_SHARE_KIND, "identity": first["identity"], "name": first["name"],
            "byte_length": first["byte_length"], "media_type": first["media_type"],
            "key_blake3": content_crypto::advanced::blake3::hash(key.as_bytes()).to_hex().to_string(),
            "can": ["view"], "published": true, "revoked_at": null, "expires_at": at(expires_at), "made_at": at(made),
        });
        let many = items.len() > 1 || items[0].get("forms").is_some();
        if many {
            value["items"] = Value::Array(items.clone());
        }
        if let Some(title) = title {
            value["title"] = json!(title);
        }
        self.check_current()?;
        self.mutate(FILE_SHARES, Mutation { id: id.clone(), expected_version: 0, request_key: id.clone(), deleted: false, value })?;
        let mut answer = json!({
            "url": format!("{origin}/share/{id}/{key}"), "share": id, "identity": first["identity"], "name": first["name"],
            "byte_length": first["byte_length"], "media_type": first["media_type"], "expires_at": at(expires_at),
        });
        if many {
            answer["items"] = json!(items.len());
        }
        Ok(answer)
    }

    /// `stop_share`: end one share now. The next request for it is refused. Stopping a stopped share answers the same.
    pub fn stop_share(&mut self, id: &str) -> Answer<Value> {
        let (version, row) = self.store.held_record_with_version(FILE_SHARES, id)?;
        let row = row.ok_or(crate::cause!(AccountFilesError::NotFound))?;
        if row.value.get("revoked_at").is_some_and(|at| !at.is_null()) {
            return Ok(json!({"share": id, "stopped": true, "already": true}));
        }
        let mut value = row.value.clone();
        value["revoked_at"] = json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        self.check_current()?;
        self.mutate(FILE_SHARES, Mutation { id: id.to_owned(), expected_version: version, request_key: format!("{id}:stop"), deleted: false, value })?;
        Ok(json!({"share": id, "stopped": true, "already": false}))
    }

    /// `keep_look`: keep the person's own look (`LOOK`), worn by every share page their route draws from the next request on.
    /// `look` is an object shaped like settings `site`; null takes the kept look away, so pages wear the computer's look or none.
    pub fn keep_look(&mut self, look: &Value) -> Answer<Value> {
        let deleted = match look {
            Value::Null => true,
            Value::Object(_) if serde_json::to_vec(look).map_or(usize::MAX, |bytes| bytes.len()) <= MOST_LOOK_BYTES => false,
            Value::Object(_) => return Err(AccountFilesError::Invalid("a look holds at most 256 KiB", crate::cause!())),
            _ => return Err(AccountFilesError::Invalid("look is an object shaped like settings site (name, theme, look_css), or null", crate::cause!())),
        };
        let (version, _) = self.store.held_record_with_version(LOOK, LOOK_ID)?;
        let value = if deleted { Value::Null } else { json!({"kind": LOOK_KIND, "look": look}) };
        let key = format!("look:{}", content_crypto::advanced::blake3::hash(format!("{version}:{value}").as_bytes()).to_hex());
        self.check_current()?;
        self.mutate(LOOK, Mutation { id: LOOK_ID.to_owned(), expected_version: version, request_key: key, deleted, value })?;
        Ok(json!({"look": if deleted { "taken away" } else { "kept" }}))
    }

    /// `list_shares`: the person's shares of files, a page in id order. A key is never answered (only its BLAKE3 is kept).
    pub fn list_shares(&self, after: Option<&str>, limit: Option<usize>) -> Answer<Value> {
        let page = self.store.list_page(FILE_SHARES, after.unwrap_or(""), limit.unwrap_or(100).clamp(1, 500))?;
        let now = chrono::Utc::now();
        let shares: Vec<Value> = page.items.iter().map(|row| {
            let ended = text(&row.value, "expires_at")
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .is_some_and(|end| end <= now);
            let state = if row.value.get("revoked_at").is_some_and(|at| !at.is_null()) { "stopped" } else if ended { "ended" } else { "open" };
            json!({"share": row.id, "name": row.value.get("name"), "identity": row.value.get("identity"), "expires_at": row.value.get("expires_at"), "state": state})
        }).collect();
        Ok(json!({"shares": shares, "next_after": page.next}))
    }

    /// The bytes `offset..offset+length` of a file (length >= 1, within the file): one ranged GET of a whole-file
    /// object, or one ranged GET per chunk the range crosses (spans record + one batch get of those chunks first).
    pub fn read_range(&self, file: &Record, offset: u64, length: u64) -> Answer<Vec<u8>> {
        let capacity = usize::try_from(length).map_err(|error| crate::carry_cause!(Error::Unavailable, error))?;
        let mut bytes = Vec::with_capacity(capacity.min(objects::MAX_RANGE_BYTES as usize));
        self.read_range_into(file, offset, length, &mut bytes)?;
        Ok(bytes)
    }

    /// One page of a file's spans, read from the store once per process and then kept (`KEPT_PAGES`). A page is kept only after
    /// it passed the checks below for this file's span count and size, which are part of the key, and the pages of a finished
    /// file are never written again (its span set is its upload's id or its identity), so a kept page is the page the store
    /// holds. Whether the file may be read is still decided by its own record on every call; only the span layout is kept.
    /// Why: each range read looked its page up two or three times (both binary searches and the seam checks), each a round
    /// trip to the person's database, about 0.2 to 0.5 s each from this Mac (sampled Dec 2 2026, 12:16 AM CST).
    fn append_page(
        &self,
        set: &str,
        span_count: u64,
        total: u64,
        page: u64,
    ) -> Answer<(Record, Vec<paged_spans::Span>)> {
        let key = (paged_spans::page_id(set, page), span_count, total);
        self.check_current()?;
        if let Some(kept) = kept_pages().lock().ok().and_then(|mut kept| kept.get(&key)) {
            return Ok((*kept).clone());
        }
        let checked = self.append_page_from_store(set, span_count, total, page)?;
        if let Ok(mut kept) = kept_pages().lock() {
            kept.keep(key, Arc::new(checked.clone()));
        }
        Ok(checked)
    }

    /// A page a finished file names that the store does not hold: the file's bytes can not be found, answered as an object the store
    /// does not hold (code namespace_bytes_missing), never as a wait (Dec 2 2026: 569 recordings whose span page was not held were
    /// answered as busy and asked again for 300 s each).
    fn append_page_from_store(
        &self,
        set: &str,
        span_count: u64,
        total: u64,
        page: u64,
    ) -> Answer<(Record, Vec<paged_spans::Span>)> {
        let id = paged_spans::page_id(set, page);
        self.check_current()?;
        let record = self
            .get(SPANS, &id)?
            .filter(|record| record.id == id)
            .ok_or_else(|| AccountFilesError::from(ObjectError::Refused(404, crate::cause!())))?;
        self.check_current()?;
        let spans = paged_spans::parse_variable_page(&record.value, set, page)
            .map_err(|error| Error::Unavailable(error.cause()))?;
        let expected = (span_count - page * paged_spans::SPANS_PER_PAGE)
            .min(paged_spans::SPANS_PER_PAGE) as usize;
        if spans.len() != expected
            || (page == 0 && record.value.get("start_offset").and_then(Value::as_u64) != Some(0))
            || (page + 1 == span_count.div_ceil(paged_spans::SPANS_PER_PAGE)
                && record.value.get("end_offset").and_then(Value::as_u64) != Some(total))
        {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        Ok((record, spans))
    }

    /// Locate every append span crossed by one read. Page byte ranges are
    /// binary-searched, then their seams and exact requested coverage are
    /// checked before the caller is allowed to fetch any chunk object.
    fn append_spans_for_range(
        &self,
        set: &str,
        span_count: u64,
        total: u64,
        offset: u64,
        end: u64,
    ) -> Answer<Vec<paged_spans::Span>> {
        if span_count == 0 || offset >= end || end > total {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        let pages = span_count.div_ceil(paged_spans::SPANS_PER_PAGE);
        let locate = |target: u64| -> Answer<u64> {
            let mut low = 0u64;
            let mut high = pages;
            while low < high {
                let middle = low + (high - low) / 2;
                let (record, _) = self.append_page(set, span_count, total, middle)?;
                let page_end = record
                    .value
                    .get("end_offset")
                    .and_then(Value::as_u64)
                    .ok_or(crate::cause!(Error::Unavailable))?;
                if target < page_end {
                    high = middle;
                } else {
                    low = middle + 1;
                }
            }
            if low >= pages {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            Ok(low)
        };
        let first = locate(offset)?;
        let last = locate(end - 1)?;
        let mut spans = Vec::new();
        let mut expected = 0u64;
        for page in first..=last {
            let (record, parsed) = self.append_page(set, span_count, total, page)?;
            let start = record
                .value
                .get("start_offset")
                .and_then(Value::as_u64)
                .ok_or(crate::cause!(Error::Unavailable))?;
            let page_end = record
                .value
                .get("end_offset")
                .and_then(Value::as_u64)
                .ok_or(crate::cause!(Error::Unavailable))?;
            if page == first {
                if page > 0 {
                    let (prior, _) = self.append_page(set, span_count, total, page - 1)?;
                    if prior.value.get("end_offset").and_then(Value::as_u64) != Some(start) {
                        return Err(crate::cause!(Error::Unavailable).into());
                    }
                } else if start != 0 {
                    return Err(crate::cause!(Error::Unavailable).into());
                }
            } else if start != expected {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            if page == last && page + 1 < pages {
                let (next, _) = self.append_page(set, span_count, total, page + 1)?;
                if next.value.get("start_offset").and_then(Value::as_u64) != Some(page_end) {
                    return Err(crate::cause!(Error::Unavailable).into());
                }
            }
            expected = page_end;
            spans.extend(parsed.into_iter().filter(|span| {
                span.offset < end
                    && span
                        .offset
                        .checked_add(span.length)
                        .is_some_and(|span_end| span_end > offset)
            }));
        }
        let mut covered = offset;
        for span in &spans {
            let span_end = span
                .offset
                .checked_add(span.length)
                .filter(|span_end| *span_end <= total)
                .ok_or(crate::cause!(Error::Unavailable))?;
            let from = offset.max(span.offset);
            let to = end.min(span_end);
            if from != covered || to <= from {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            covered = to;
        }
        if covered != end {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        Ok(spans)
    }

    /// Deliver one canonical BLAKE3 file identity without a transport frame or a second byte store. The sink is
    /// borrowed and must remain private until this succeeds. Every logical range retains the existing bounded
    /// reader and byte admission; each sink write checks the caller's live control before and
    /// after delivery, including short writes and interrupted writes. The caller must bind that control to fresh
    /// authorization for this exact `read_file`, as well as cancellation and its deadline.
    pub(crate) fn stream_to(
        &self,
        identity: &str,
        max_bytes: u64,
        sink: &mut dyn std::io::Write,
    ) -> Answer<StreamedFile> {
        use content_crypto::Multihash;
        self.check_current()?;
        let hash = Multihash::from_code_hex(identity).map_err(|_| {
            AccountFilesError::Invalid("a canonical BLAKE3 file identity is required", crate::cause!())
        })?;
        if hash.code != Multihash::BLAKE3_CODE
            || hash.as_bytes().len() != blake3::OUT_LEN
            || hash.to_code_hex() != identity
        {
            return Err(AccountFilesError::Invalid(
                "a canonical BLAKE3 file identity is required",
             crate::cause!()));
        }
        let file = self
            .get(FILES, identity)?
            .ok_or(crate::cause!(AccountFilesError::NotFound))?;
        self.check_current()?;
        if file.id != identity || text(&file.value, "kind") != Some(FILE_KIND) {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        let length = file
            .value
            .get("byte_length")
            .and_then(Value::as_u64)
            .ok_or(crate::cause!(Error::Unavailable))?;
        if length > max_bytes {
            return Err(AccountFilesError::Invalid(
                "the file exceeds the caller's byte bound",
             crate::cause!()));
        }
        // As read_file does, an empty logical file needs no physical request. Its canonical hash and the final
        // file row still have to agree. Raw object EOF is a separate storage audit, not input-read authority.
        let mut digest = blake3::Hasher::new();
        let mut offset = 0u64;
        while offset < length {
            let window = (length - offset).min(READ_MAX_BYTES);
            let next = offset
                .checked_add(window)
                .filter(|next| *next <= max_bytes)
                .ok_or(crate::cause!(Error::Unavailable))?;
            let bytes = self.read_range(&file, offset, window)?;
            self.check_current()?;
            if bytes.len() as u64 != window {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            digest.update(&bytes);
            let mut remaining = bytes.as_slice();
            while !remaining.is_empty() {
                self.check_current()?;
                let written = crate::io_operation!(sink.write(remaining));
                self.check_current()?;
                match written {
                    Ok(written) if written > 0 && written <= remaining.len() => {
                        remaining = &remaining[written..]
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(Error::Unavailable(crate::refusal_cause::Caused::cause(&error)).into()),
                    _ => return Err(crate::cause!(Error::Unavailable).into()),
                }
            }
            offset = next;
        }
        if digest.finalize().as_bytes().as_slice() != hash.as_bytes() {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        self.check_current()?;
        let current = self.get(FILES, identity)?.ok_or(crate::cause!(Error::Unavailable))?;
        self.check_current()?;
        if current.id != file.id || current.version != file.version || current.value != file.value {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        Ok(StreamedFile {
            byte_length: offset,
            identity: file.id,
        })
    }

    /// `length` bytes of `file` from `offset`, written to `out` in order as the store sends them: the range's first byte goes on as
    /// soon as it comes, never after its last. On a failure `out` may hold the first part of the range.
    ///
    /// Every byte the program hands to anyone passes here (a span, a whole file read window by window, a share's bytes), so a range
    /// handed on whole is counted delivered here, once (`Admission::delivered`, the reader row of `usage.rs`), unless the call is a
    /// relay's (`CallControl::relayed`), whose reader tells its own deliveries. Bytes read from the store and not handed on are
    /// then what the reader row shows read and not delivered.
    pub fn read_range_into(
        &self,
        file: &Record,
        offset: u64,
        length: u64,
        out: &mut (dyn Write + Send),
    ) -> Answer<()> {
        self.write_range_into(file, offset, length, out)?;
        if !self.control.relayed {
            self.control.admission.delivered(length);
        }
        Ok(())
    }

    /// `read_range_into` without its count of the delivery.
    fn write_range_into(
        &self,
        file: &Record,
        offset: u64,
        length: u64,
        out: &mut (dyn Write + Send),
    ) -> Answer<()> {
        let spans = file.value.get("spans").and_then(Value::as_u64).unwrap_or(0);
        let byte_length = file
            .value
            .get("byte_length")
            .and_then(Value::as_u64)
            .ok_or(crate::cause!(Error::Unavailable))?;
        let end = offset
            .checked_add(length)
            .filter(|end| length > 0 && *end <= byte_length)
            .ok_or(crate::cause!(Error::Unavailable))?;
        let layout = file.value.get("span_layout");
        let span_set = file.value.get("span_set");
        let mut pieces: Vec<(u64, u64, String)> = Vec::new();
        if layout.is_some() || span_set.is_some() {
            let set = span_set.and_then(Value::as_str).ok_or(crate::cause!(Error::Unavailable))?;
            match layout.and_then(Value::as_str) {
                Some(layout) if paged_spans::is_variable(layout) => {
                    if spans == 0 {
                        return Err(crate::cause!(Error::Unavailable).into());
                    }
                    for span in self.append_spans_for_range(set, spans, byte_length, offset, end)? {
                        pieces.push((span.offset, span.length, span.chunk));
                    }
                }
                Some(paged_spans::LAYOUT) => {
                    if spans == 0
                        || spans
                            != byte_length.div_ceil(content_crypto::subtree::SUBTREE_BYTES as u64)
                    {
                        return Err(crate::cause!(Error::Unavailable).into());
                    }
                    let ordinals = paged_spans::crossed(offset, length, byte_length)
                        .map_err(|error| Error::Unavailable(error.cause()))?;
                    let page_numbers: BTreeSet<u64> = ordinals
                        .iter()
                        .map(|ordinal| paged_spans::page_number(*ordinal))
                        .collect();
                    let page_ids: Vec<String> = page_numbers
                        .iter()
                        .map(|page| paged_spans::page_id(set, *page))
                        .collect();
                    let page_id_refs: Vec<&str> = page_ids.iter().map(String::as_str).collect();
                    self.check_current()?;
                    let page_records = self.store.get_many(SPANS, &page_id_refs)?;
                    self.check_current()?;
                    let mut parsed_pages = Vec::with_capacity(page_numbers.len());
                    for ((page, page_id), record) in
                        page_numbers.iter().zip(page_ids.iter()).zip(page_records)
                    {
                        let record = record
                            .filter(|record| record.id == *page_id)
                            .ok_or_else(|| AccountFilesError::from(ObjectError::Refused(404, crate::cause!())))?;
                        let parsed = paged_spans::parse_page(&record.value, set, *page)
                            .map_err(|error| Error::Unavailable(error.cause()))?;
                        parsed_pages.push((*page, parsed));
                    }
                    for ordinal in ordinals {
                        let page = paged_spans::page_number(ordinal);
                        let spans = parsed_pages
                            .iter()
                            .find(|(held, _)| *held == page)
                            .map(|(_, spans)| spans)
                            .ok_or(crate::cause!(Error::Unavailable))?;
                        let span = spans
                            .get((ordinal % paged_spans::SPANS_PER_PAGE) as usize)
                            .ok_or(crate::cause!(Error::Unavailable))?;
                        pieces.push((span.offset, span.length, span.chunk.clone()));
                    }
                }
                _ => return Err(crate::cause!(Error::Unavailable).into()),
            }
        } else if spans > 0 {
            // Migrated files keep their original single-array span record.
            let held = self.get(SPANS, &file.id)?.ok_or_else(|| AccountFilesError::from(ObjectError::Refused(404, crate::cause!())))?;
            let list = held
                .value
                .get("spans")
                .and_then(Value::as_array)
                .ok_or(crate::cause!(Error::Unavailable))?;
            for span in list {
                let (Some(start), Some(size), Some(chunk)) = (
                    span.get("offset").and_then(Value::as_u64),
                    span.get("length").and_then(Value::as_u64),
                    span.get("chunk").and_then(Value::as_str),
                ) else {
                    return Err(crate::cause!(Error::Unavailable).into());
                };
                let span_end = start
                    .checked_add(size)
                    .filter(|span_end| size > 0 && *span_end <= byte_length)
                    .ok_or(crate::cause!(Error::Unavailable))?;
                if start < end && span_end > offset {
                    pieces.push((start, size, chunk.to_owned()));
                }
            }
        }
        if spans == 0 {
            // A file kept as one object: its bytes are kept under the file's own identity (`block_copies.rs`).
            let origin = text(&file.value, "origin").ok_or(crate::cause!(Error::Unavailable))?;
            let key = text(&file.value, "key").ok_or(crate::cause!(Error::Unavailable))?;
            self.check_current()?;
            let whole = block_copies::Want { identity: Some(&file.id), size: byte_length, origin, key, from: offset, length };
            self.read_wanted(&[whole], out)?;
            return self.check_current();
        }
        // Prove the selected pieces partition this exact window before a physical read. Corrupt overlapping,
        // repeated, gapped or unordered spans must not turn one bounded read into many reads whose bytes are only
        // rejected after collection. Both legacy and paged layouts pass through this one coverage check.
        let mut covered = offset;
        for (start, size, _) in &pieces {
            let span_end = start
                .checked_add(*size)
                .filter(|span_end| *size > 0 && *span_end <= byte_length)
                .ok_or(crate::cause!(Error::Unavailable))?;
            let from = offset.max(*start);
            let to = end.min(span_end);
            if from != covered || to <= from {
                return Err(crate::cause!(Error::Unavailable).into());
            }
            covered = to;
        }
        if covered != end {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        let chunk_ids: Vec<&str> = pieces.iter().map(|(_, _, chunk)| chunk.as_str()).collect();
        self.check_current()?;
        let chunks = self.store.get_many(CHUNKS, &chunk_ids)?;
        self.check_current()?;
        let mut wanted: Vec<block_copies::Want<'_>> = Vec::with_capacity(pieces.len());
        for ((start, size, id), chunk) in pieces.iter().zip(&chunks) {
            // A span that names a chunk this account holds no row for: its bytes are not kept anywhere this account can read, so the
            // answer is the one a store gives for an object it does not hold (code namespace_bytes_missing), never a wait to try again.
            // Dec 2 2026: 569 recordings whose span named an unheld chunk were answered as busy and retried for 300 s each.
            let chunk = chunk.as_ref().ok_or_else(|| AccountFilesError::from(ObjectError::Refused(404, crate::cause!())))?;
            let from = offset.max(*start);
            let to = end.min(start + size);
            let origin = text(&chunk.value, "origin").ok_or(crate::cause!(Error::Unavailable))?;
            let key = text(&chunk.value, "key").ok_or(crate::cause!(Error::Unavailable))?;
            // A chunk object's bytes are kept under its own identity, only when its row's length is the span's (anything else is
            // read as asked and kept nowhere).
            let identity = chunk.value.get("byte_length").and_then(Value::as_u64).filter(|length| length == size).map(|_| id.as_str());
            wanted.push(block_copies::Want { identity, size: *size, origin, key, from: from - start, length: to - from });
        }
        // The pieces of one window are independent objects, so their reads are in flight together (as many as the window has, until the
        // store refuses one for load): a file kept as 32 KiB pages otherwise costs one store round trip per page, one after another.
        self.check_current()?;
        self.read_wanted(&wanted, out)?;
        self.check_current()
    }

    /// The pieces of one window, written to `out` in the order asked. Every piece of a window is wanted and none depends on another,
    /// so as many store reads are in flight as the window has pieces to read: the rate wanted is as fast as the caller reads, so no
    /// number below the window is typed anywhere. The one ceiling is the store's own: a read it refuses for load (HTTP 429 or 503)
    /// lowers `IN_FLIGHT_CEILING` to half of what was in flight, is read again at that width, and each window that ran at the ceiling
    /// without a refusal gives one back. Any other failure ends the window at once, and no later piece starts after it. A piece in
    /// hand (a kept copy) is written in its turn; the piece next in order is read straight into `out`, so its first byte goes on as
    /// the store sends it; a piece that comes before the ones ahead of it is held until they are written (`read_piece`).
    pub(super) fn read_pieces(&self, pieces: Vec<Piece<'_>>, out: &mut (dyn Write + Send)) -> Answer<()> {
        self.read_pieces_under(&IN_FLIGHT_CEILING, pieces, out)
    }

    /// `read_pieces` under the ceiling it is given.
    fn read_pieces_under(&self, in_flight_ceiling: &std::sync::atomic::AtomicUsize, pieces: Vec<Piece<'_>>, out: &mut (dyn Write + Send)) -> Answer<()> {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let objects: &dyn Objects = self.objects.as_ref();
        let copies = self.copies.as_deref();
        let count = pieces.len();
        let mut standing = Order::default();
        let mut reads: Vec<(usize, Read<'_>)> = Vec::new();
        for (at, piece) in pieces.into_iter().enumerate() {
            match piece {
                Piece::InHand(bytes) => {
                    standing.held.insert(at, bytes);
                }
                Piece::Read(read) => reads.push((at, read)),
            }
        }
        let out = Mutex::new(out);
        write_held(&mut standing, &out)?;
        let order = Mutex::new(standing);
        let mut pending: Vec<usize> = (0..reads.len()).collect();
        while !pending.is_empty() {
            let ceiling = in_flight_ceiling.load(Ordering::Acquire);
            let width = pending.len().min(ceiling).max(1);
            let next = AtomicUsize::new(0);
            let failed = AtomicBool::new(false);
            let refused = AtomicBool::new(false);
            let slots: Vec<Mutex<Option<Result<(), ObjectError>>>> = pending.iter().map(|_| Mutex::new(None)).collect();
            let work = || loop {
                let at = next.fetch_add(1, Ordering::AcqRel);
                let Some(&wanted) = pending.get(at) else { return };
                if failed.load(Ordering::Acquire) {
                    return;
                }
                let (piece, read) = &reads[wanted];
                let read = read_piece(objects, copies, &order, &out, *piece, read);
                match &read {
                    Err(ObjectError::Refused(429 | 503, _)) => refused.store(true, Ordering::Release),
                    Err(_) => failed.store(true, Ordering::Release),
                    Ok(()) => {}
                }
                *slots[at].lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(read);
            };
            if width == 1 {
                work();
            } else {
                std::thread::scope(|workers| {
                    for _ in 0..width {
                        workers.spawn(work);
                    }
                });
            }
            let mut again = Vec::new();
            for (slot, wanted) in slots.into_iter().zip(&pending) {
                match slot.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner) {
                    Some(Ok(())) => {}
                    Some(Err(ObjectError::Refused(429 | 503, _))) => again.push(*wanted),
                    Some(Err(error)) => return Err(error.into()),
                    None if refused.load(Ordering::Acquire) => again.push(*wanted),
                    None => return Err(crate::cause!(Error::Unavailable).into()),
                }
            }
            if !again.is_empty() {
                if width == 1 {
                    return Err(ObjectError::Refused(503, crate::cause!()).into());
                }
                in_flight_ceiling.store((width / 2).max(1), Ordering::Release);
            } else if ceiling != usize::MAX && width == ceiling {
                in_flight_ceiling.fetch_add(1, Ordering::AcqRel);
            }
            pending = again;
        }
        if order.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner).next != count {
            return Err(crate::cause!(Error::Unavailable).into());
        }
        Ok(())
    }

    /// `write_file`: keep `bytes` under `name`. The bytes go to the first store (by rank, among the stores that take
    /// new bytes) that accepts them, then the file record, then the name record (and any missing folder records).
    /// Content already kept is not sent again.
    pub fn write_file(
        &mut self,
        name: &str,
        bytes: &[u8],
        media_type: &str,
        origins: &[(String, Origin)],
    ) -> Answer<Value> {
        self.write_file_expecting(name, bytes, media_type, origins, write::Naming::At(None))
    }

    /// `retype_files`: decide the type of each file record that kept none (a missing or octet-stream type), from its first bytes and
    /// the ending of its first name (`media_type::decide`), and write it through the store's versioned mutate. A record with a stated
    /// type is left as it is, so a second pass changes nothing. Records are read a page at a time from `after`. Before each record the
    /// call's control is checked: when it stops, the answer has `stopped` true and `next_after` names the last record done (the cursor
    /// to resume from, or the caller's own `after` when none was done). `done` is true only when the last page is finished.
    pub fn retype_files(&mut self, after: Option<&str>, limit: Option<usize>) -> Answer<Value> {
        let page = self.store.list_page(FILES, after.unwrap_or(""), limit.unwrap_or(media_type::retype_page()).clamp(1, MAX_PAGE_ITEMS))?;
        let (mut examined, mut retyped, mut unchanged) = (0usize, 0usize, 0usize);
        let mut resume = after.map(str::to_owned);
        let mut stopped = false;
        for record in &page.items {
            if self.check_current().is_err() {
                stopped = true;
                break;
            }
            examined += 1;
            if media_type::is_unknown(text(&record.value, "media_type").unwrap_or_default()) {
                let size = record.value.get("byte_length").and_then(Value::as_u64).unwrap_or(0);
                let head = if size == 0 { Vec::new() } else { self.read_range(record, 0, size.min(media_type::head_length() as u64))? };
                let name = record.value.get("names").and_then(Value::as_array).and_then(|names| names.first()).and_then(Value::as_str).unwrap_or_default();
                let decided = media_type::decide(name, &head);
                if media_type::is_unknown(&decided) {
                    unchanged += 1;
                } else {
                    let mut value = record.value.clone();
                    value["media_type"] = json!(decided);
                    self.mutate(FILES, Mutation { id: record.id.clone(), expected_version: record.version, request_key: format!("retype:{}:{decided}", record.id), deleted: false, value })?;
                    retyped += 1;
                }
            }
            resume = Some(record.id.clone());
        }
        let next_after = if stopped { resume } else { page.next };
        let done = !stopped && next_after.is_none();
        Ok(json!({"examined": examined, "retyped": retyped, "unchanged": unchanged, "next_after": next_after, "stopped": stopped, "done": done}))
    }

    /// The same write. When `expected` is given it is the name's version the caller read (0: the name must not be there): a name
    /// that is another version now is refused with a conflict before any byte is sent, and the name is written only at that version.
    /// The name a file whose name is set once gets, with that name's version now: `asked` when no file holds it or it
    /// already names `identity`, else `asked` with the identity's first 8 hex (`name_with_identity`); both held by other bytes
    /// is a conflict. A name is never replaced.
    pub(super) fn name_set_once(&self, asked: &str, identity: &str) -> Answer<(String, i64)> {
        for candidate in [asked.to_owned(), name_with_identity(asked, identity)] {
            let (version, record) = self.held(&names_scope(parent(&candidate)), &candidate)?;
            if record.as_ref().and_then(|record| text(&record.value, "file")).is_some_and(|file| file != identity) {
                continue;
            }
            return Ok((candidate, version));
        }
        Err(AccountFilesError::Records(crate::cause!(Error::Conflict), crate::cause!()))
    }

    /// `name_held_file`: give bytes Files already holds (`identity`) the name `asked` by the set-once rule (`name_set_once`): the
    /// asked name when no file holds it or it already names these bytes, else the asked name with the identity's first 8 hex;
    /// both held by other bytes is a conflict and nothing is named. No name is ever replaced, and a name that already names these
    /// bytes is left as it is. It is the naming half of `write_file` for bytes that were kept but never named (an upload cut off
    /// between its file row and its name, Dec 2 2026), so nothing is sent again. Answers the name row given.
    pub fn name_held_file(&mut self, asked: &str, identity: &str, modified_at_ms: Option<i64>) -> Answer<Value> {
        self.check_current()?;
        write::validate_name(asked)?;
        let file = self.get(FILES, identity)?.ok_or(crate::cause!(AccountFilesError::NotFound))?;
        let byte_length = file.value.get("byte_length").and_then(Value::as_u64)
            .ok_or(AccountFilesError::Invalid("the file record has no length", crate::cause!()))?;
        let (name, version) = self.name_set_once(asked, identity)?;
        self.ensure_file_lists_name(identity, &file, &name)?;
        let named = self.get(&names_scope(parent(&name)), &name)?;
        if named.as_ref().and_then(|record| text(&record.value, "file")) != Some(identity) {
            let now = now_iso();
            let request = format!("name-held:{}", blake3::hash(format!("{name}\0{identity}").as_bytes()).to_hex());
            self.place_name(&name, identity, byte_length, modified_at_ms, &now, &request, Some(version))?;
        }
        self.with_name_row(&name, json!({ "identity": identity, "name": name, "byte_length": byte_length, "already_kept": true }))
    }

    pub fn write_file_expecting(
        &mut self,
        name: &str,
        bytes: &[u8],
        media_type: &str,
        origins: &[(String, Origin)],
        naming: write::Naming,
    ) -> Answer<Value> {
        self.check_current()?;
        let recorded = media_type::recorded(name, bytes, media_type);
        let media_type = recorded.as_str();
        if !name.starts_with('/') || name.ends_with('/') || name.contains('\0') {
            return Err(AccountFilesError::Invalid(
                "name must be an absolute file path",
             crate::cause!()));
        }
        if bytes.len() > WRITE_MAX_BYTES {
            return Err(AccountFilesError::Invalid(
                "a written file is at most 16 MiB; larger files upload in pieces",
             crate::cause!()));
        }
        let identity = format!("1f:{}", blake3::hash(bytes).to_hex());
        let (name, name_version) = match naming {
            write::Naming::At(expected) => {
                let (version, named) = self.held(&names_scope(parent(name)), name)?;
                expect_name_version(expected, version, named.is_some())?;
                (name.to_owned(), expected.map(|_| version))
            }
            write::Naming::Once => {
                let (chosen, version) = self.name_set_once(name, &identity)?;
                (chosen, Some(version))
            }
        };
        let name = name.as_str();
        let now = now_iso();
        let held = self.get(FILES, &identity)?;
        let already_kept = held.is_some();
        let request = |what: &str| format!("namespace-write:{}", blake3::hash(format!("{what}\0{name}\0{identity}\0{now}").as_bytes()).to_hex());
        match held {
            Some(file) => {
                let mut value = file.value.clone();
                if lists_name(&mut value, name)? {
                    self.mutate(
                        FILES,
                        Mutation {
                            id: identity.clone(),
                            expected_version: file.version,
                            request_key: request("file"),
                            deleted: false,
                            value,
                        },
                    )?;
                }
            }
            None => {
                let mut ranked: Vec<&(String, Origin)> = origins
                    .iter()
                    .filter(|(_, origin)| origin.takes_new_bytes)
                    .collect();
                ranked.sort_by_key(|(_, origin)| origin.rank);
                let mut kept = None;
                let mut refused = None;
                for (id, origin) in ranked {
                    // A copy of a person's state folder must never write into the person's real store: a store off
                    // this computer's loopback takes new bytes from the one folder it was bound to, and from no other.
                    if let Some(home) = &self.home {
                        if !origin.is_loopback()
                            && origin.bound_to.as_deref() != Some(home.as_str())
                        {
                            refused = Some(ObjectError::NotBound(id.clone(), crate::cause!()));
                            continue;
                        }
                    }
                    let key = format!("{}{identity}", origin.file_key_prefix);
                    self.check_current()?;
                    let started = self.now_ms();
                    match self.objects.write(id, &key, bytes, media_type) {
                        Ok(()) => {
                            // Bytes that raced a release of the same object are sent again (release.rs `may_record`).
                            self.record_or_again(id, &key, started)?;
                            kept = Some((id.clone(), key));
                            break;
                        }
                        Err(error) => refused = Some(error),
                    }
                    self.check_current()?;
                }
                let (origin, key) = kept.ok_or_else(|| {
                    refused.map_or(
                        AccountFilesError::Invalid("the account has no store", crate::cause!()),
                        |value| AccountFilesError::Objects(value, crate::cause!()),
                    )
                })?;
                let value = json!({
                    "kind": FILE_KIND, "byte_length": bytes.len(), "media_type": media_type, "origin": origin, "key": key,
                    "stored_at": now, "checked_at": now, "spans": 0, "aliases": [], "names": [name],
                });
                // A file whose bytes were given back left a tombstone (`release.rs`): kept again, it names that version.
                let (version, _) = self.held(FILES, &identity)?;
                self.mutate(
                    FILES,
                    Mutation {
                        id: identity.clone(),
                        expected_version: version,
                        request_key: request("file"),
                        deleted: false,
                        value,
                    },
                )?;
            }
        }
        self.place_name(
            name,
            &identity,
            bytes.len() as u64,
            None,
            &now,
            &request("name"),
            name_version,
        )?;
        self.with_name_row(name, json!({ "identity": identity, "name": name, "byte_length": bytes.len(), "media_type": media_type, "already_kept": already_kept }))
    }

    /// Point `name` at `identity`: one name record, the previous file's names when the name moved, and folder records
    /// for folders that do not exist yet (walked up until one exists). `modified_at_ms` is when the bytes were last
    /// changed where they came from (a file taken from a computer folder keeps its own time), else null. `name_version`, when
    /// given, is the only version the name record is written at (the caller's compare-and-set).
    #[allow(clippy::too_many_arguments)]
    fn place_name(
        &mut self,
        name: &str,
        identity: &str,
        byte_length: u64,
        modified_at_ms: Option<i64>,
        now: &str,
        request_key: &str,
        name_version: Option<i64>,
    ) -> Answer<()> {
        let scope = names_scope(parent(name));
        let (version, held) = self.held(&scope, name)?;
        let expected_version = name_version.unwrap_or(version);
        let previous = held
            .as_ref()
            .and_then(|record| text(&record.value, "file"))
            .filter(|file| *file != identity)
            .map(str::to_owned);
        let value = json!({
            "kind": NAME_KIND, "name": name, "identity": identity, "file": identity, "byte_length": byte_length,
            "modified_at_ms": modified_at_ms, "named_at": now,
        });
        if held.as_ref().is_some_and(|record| record.value == value) {
            return Ok(());
        }
        self.mutate(
            &scope,
            Mutation {
                id: name.into(),
                expected_version,
                request_key: request_key.into(),
                deleted: false,
                value,
            },
        )?;
        if let Some(previous) = previous {
            if let Some(file) = self.get(FILES, &previous)? {
                let mut value = file.value.clone();
                if let Some(names) = value["names"].as_array_mut() {
                    names.retain(|held| held.as_str() != Some(name));
                    self.mutate(
                        FILES,
                        Mutation {
                            id: previous,
                            expected_version: file.version,
                            request_key: format!("{request_key}:left"),
                            deleted: false,
                            value,
                        },
                    )?;
                }
            }
        }
        self.ensure_folders(&LIVE, parent(name), request_key, None)
    }

    /// Folder records in `tree` for `folder` and each ancestor that has none yet (walked up until one exists). A folder made
    /// for a carried folder (`carry`, a move, set-aside or put-back) takes the item of the folder it was carried from.
    fn ensure_folders(&mut self, tree: &Tree, folder: &str, request_key: &str, carry: Option<names::Carry<'_>>) -> Answer<()> {
        let mut folder = folder.to_owned();
        while folder != "/" {
            let scope = tree.folders(parent(&folder));
            let (expected_version, held) = self.held(&scope, &folder)?;
            if held.is_some() {
                break;
            }
            let mut value = json!({ "kind": FOLDER_KIND, "folder": folder });
            if let Some(carry) = carry.filter(|carry| !carry.kept) {
                if let Some(rest) = folder.strip_prefix(carry.to).filter(|rest| rest.is_empty() || rest.starts_with('/')) {
                    let from = format!("{}{rest}", carry.from);
                    if let Some(item) = self.get(&carry.source.folders(parent(&from)), &from)?.and_then(|record| record.value.get("item").cloned()) {
                        value["item"] = item;
                    }
                }
            }
            self.mutate(
                &scope,
                Mutation {
                    id: folder.clone(),
                    expected_version,
                    request_key: format!("{request_key}:folder"),
                    deleted: false,
                    value,
                },
            )?;
            folder = parent(&folder).to_owned();
        }
        Ok(())
    }

    /// One tool call of the contract, by the Worker's tool name and input fields (`src/file-tools.mjs`). None when
    /// the name is not an account's files tool, so a caller can continue to its next tool owner. An operation that
    /// keeps a use of the file it names (DATA `recent.uses`) keeps it when it answered (`recent.rs`).
    pub fn call(&mut self, tool: &str, input: &Value) -> Option<Answer<Value>> {
        let skip_recent_use = self.skip_recent_use(tool, input);
        let answer = self.call_one(tool, input, None)?;
        Some(answer.map(|answer| {
            if skip_recent_use {
                answer
            } else {
                self.keep_use(tool, input, answer)
            }
        }))
    }

    /// One tool call whose read answer is selected to fit its caller's complete response envelope.
    pub fn call_fitting(
        &mut self,
        tool: &str,
        input: &Value,
        fits: &dyn Fn(&Value) -> bool,
    ) -> Option<Answer<Value>> {
        let skip_recent_use = self.skip_recent_use(tool, input);
        let answer = self.call_one(tool, input, Some(fits))?;
        Some(answer.and_then(|answer| {
            let answer = if skip_recent_use {
                answer
            } else {
                self.keep_use_fitting(tool, input, answer, Some(fits))
            };
            if tool != "read_file" || fits(&answer) {
                Ok(answer)
            } else {
                Err(crate::cause!(Error::OutcomeUnknown).into())
            }
        }))
    }

    /// A provisional prefix is not yet an immutable file-use event. Replaying
    /// an already-finished write is the same event as its first finish, so do
    /// not append a second recent-use mutation for that retry.
    fn skip_recent_use(&self, tool: &str, input: &Value) -> bool {
        let Some(upload_id) = input.get("upload_id").and_then(Value::as_str) else {
            return false;
        };
        self.get(UPLOADS, upload_id)
            .ok()
            .flatten()
            .is_some_and(|upload| {
                let status = text(&upload.value, "status").unwrap_or("open");
                (tool == "read_file" && status == "open")
                    || (tool == "write_file_finish" && status == "finished")
            })
    }

    /// One tool call, without the use it may keep.
    fn call_one(
        &mut self,
        tool: &str,
        input: &Value,
        fits: Option<&dyn Fn(&Value) -> bool>,
    ) -> Option<Answer<Value>> {
        let field = |name: &str| input.get(name).and_then(Value::as_str);
        let number = |name: &str| input.get(name).and_then(Value::as_u64);
        let asked = || {
            field("name_or_identity")
                .ok_or(AccountFilesError::Invalid("name_or_identity is required", crate::cause!()))
        };
        Some(match tool {
            "list_files" if input["recursive"] == true => self.list_files_recursively(
                field("folder"),
                field("after"),
                number("limit").map(|limit| limit as usize),
                field("device"),
            ),
            "list_files" => self.list_files(
                field("folder"),
                field("after"),
                number("limit").map(|limit| limit as usize),
                field("device"),
            ),
            "list_changes" => self.list_changes(
                field("after"),
                number("limit").map(|limit| limit as usize),
                input.get("wait") == Some(&Value::Bool(true)),
                field("device"),
            ),
            "show_item" => field("item")
                .ok_or(AccountFilesError::Invalid("item is required", crate::cause!()))
                .and_then(|item| self.show_item(item, field("device"))),
            "set_pin_rule" => self.set_pin_rule(input),
            "remove_pin_rule" => match (field("id"), input.get("expected_version").and_then(Value::as_i64)) {
                (Some(id), Some(expected)) => self.remove_pin_rule(id, expected),
                _ => Err(AccountFilesError::Invalid("id and expected_version are required", crate::cause!())),
            },
            "list_pin_rules" => self.list_pin_rules(field("device"), field("after"), number("limit").map(|limit| limit as usize)),
            "bounds" => self.bounds(),
            "make_folder" => match (field("name"), input.get("expected_version").and_then(Value::as_i64)) {
                (Some(name), Some(expected)) => self.make_folder(name, expected),
                _ => Err(AccountFilesError::Invalid("name and expected_version are required", crate::cause!())),
            },
            "thumbnail" => match (field("name_or_identity"), number("size")) {
                (Some(asked), Some(size)) => self.thumbnail(asked, size),
                _ => Err(AccountFilesError::Invalid("name_or_identity and size are required", crate::cause!())),
            },
            "find_file" => asked().and_then(|asked| self.find_file(asked)),
            "files_summary" => self.files_summary(),
            "usage_days" => usage::days(
                &self.store,
                field("after"),
                number("limit").map(|limit| limit as usize),
            )
            .map_err(AccountFilesError::from),
            "search" => field("question")
                .ok_or(AccountFilesError::Invalid("question is required", crate::cause!()))
                .and_then(|question| self.search(question, number("limit"))),
            "search_files" => field("question")
                .ok_or(AccountFilesError::Invalid("question is required", crate::cause!()))
                .and_then(|question| self.search_files(field("folder"), question, field("after"), number("limit"))),
            "show_file" => asked().and_then(|asked| self.show_file(asked)),
            "file_objects" => asked().and_then(|asked| self.file_objects(asked)),
            "stop_share" => field("id")
                .ok_or(AccountFilesError::Invalid("id is required", crate::cause!()))
                .and_then(|id| self.stop_share(id)),
            "list_shares" => self.list_shares(field("after"), number("limit").map(|limit| limit as usize)),
            // A tidy-up of the person's files (tidy.rs): suggestions, the person's choices, one tidy-up applied and undone.
            "tidy_propose" => match input.get("items").and_then(Value::as_array) {
                Some(items) => self.tidy_propose(items, field("produced_by")),
                None => Err(AccountFilesError::Invalid("items is a list of {name, title?, folder?, evidence}", crate::cause!())),
            },
            "tidy_list" => self.tidy_list(field("state")),
            "tidy_decide" => match input.get("decisions").and_then(Value::as_array) {
                Some(decisions) => self.tidy_decide(decisions),
                None => Err(AccountFilesError::Invalid("decisions is a list of {id, choice: accept or reject}", crate::cause!())),
            },
            "tidy_apply" => match input.get("ids") {
                None | Some(Value::Null) => self.tidy_apply(None, field("name")),
                Some(Value::Array(ids)) if ids.iter().all(Value::is_string) => self.tidy_apply(Some(ids), field("name")),
                Some(_) => Err(AccountFilesError::Invalid("ids is a list of suggestion ids, or left out to apply every accepted one", crate::cause!())),
            },
            "tidy_undo" => self.tidy_undo(field("id")),
            "retype_files" => self.retype_files(field("after"), number("limit").map(|limit| limit as usize)),
            "repair_span_page" => asked().and_then(|asked| self.repair_span_page(asked, field("spans_from"))),
            "name_held_file" => match (field("identity"), field("name")) {
                (Some(identity), Some(name)) => self.name_held_file(name, identity, input.get("modified_at_ms").and_then(Value::as_i64)),
                _ => Err(AccountFilesError::Invalid("identity and name are required", crate::cause!())),
            },
            "tidy_history" => self.tidy_history(number("limit").map(|limit| limit as usize)),
            "keep_look" => input.get("look").ok_or(AccountFilesError::Invalid("look is required (an object, or null to take it away)", crate::cause!()))
                .and_then(|look| self.keep_look(&look.clone())),
            "share_file" => {
                let seconds = number("seconds").ok_or(AccountFilesError::Invalid("seconds is required", crate::cause!()));
                let forms_of = |value: Option<&Value>| -> Answer<BTreeMap<String, String>> {
                    match value {
                        None | Some(Value::Null) => Ok(BTreeMap::new()),
                        Some(Value::Object(forms)) => forms.iter().map(|(form, file)| file.as_str().map(|file| (form.clone(), file.to_owned()))
                            .ok_or(AccountFilesError::Invalid("each form names a file of the person's (a name or a content identity)", crate::cause!()))).collect(),
                        Some(_) => Err(AccountFilesError::Invalid("forms maps a form's name to a file of the person's", crate::cause!())),
                    }
                };
                let asked: Answer<Vec<(String, BTreeMap<String, String>)>> = match (input.get("items").and_then(Value::as_array), field("name_or_identity")) {
                    (Some(items), None) => items.iter().map(|item| match item {
                        Value::String(name) => Ok((name.clone(), BTreeMap::new())),
                        Value::Object(_) => item.get("name_or_identity").and_then(Value::as_str)
                            .ok_or(AccountFilesError::Invalid("each item names name_or_identity", crate::cause!()))
                            .and_then(|name| Ok((name.to_owned(), forms_of(item.get("forms"))?))),
                        _ => Err(AccountFilesError::Invalid("each item is a file's name or {name_or_identity, forms?}", crate::cause!())),
                    }).collect(),
                    (None, Some(name)) => forms_of(input.get("forms")).map(|forms| vec![(name.to_owned(), forms)]),
                    _ => Err(AccountFilesError::Invalid("name one file (name_or_identity) or many (items), not both", crate::cause!())),
                };
                seconds.and_then(|seconds| self.share_files(&asked?, field("title"), seconds))
            }
            "read_file" => asked().and_then(|asked| {
                let base64 = match input.get("encoding") {
                    None => false,
                    Some(Value::String(value)) if value == "auto" => false,
                    Some(Value::String(value)) if value == "base64" => true,
                    _ => {
                        return Err(AccountFilesError::Invalid(
                            "encoding must be auto or base64",
                         crate::cause!()));
                    }
                };
                if input.get("upload_id").is_some() {
                    let upload_id = field("upload_id")
                        .ok_or(AccountFilesError::Invalid("upload_id must be a string", crate::cause!()))?;
                    self.read_provisional_file(
                        asked,
                        upload_id,
                        number("offset").unwrap_or(0),
                        number("length"),
                        base64,
                        fits,
                    )
                } else {
                    self.read_file_encoded_fitting(
                        asked,
                        number("offset").unwrap_or(0),
                        number("length"),
                        base64,
                        fits,
                    )
                }
            }),
            "read_file_span" => asked().and_then(|asked| {
                let (Some(offset), Some(length)) = (number("offset"), number("length")) else {
                    return Err(AccountFilesError::Invalid("offset and length are required", crate::cause!()));
                };
                match input.get("raw") {
                    None | Some(Value::Bool(false)) => self.read_file_span(asked, offset, length),
                    Some(Value::Bool(true)) => self.read_file_span_raw(asked, offset, length),
                    Some(_) => Err(AccountFilesError::Invalid("raw is true or false", crate::cause!())),
                }
            }),
            "write_file" => (|| {
                let name = field("name").ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))?;
                let bytes = match (field("content_base64"), field("text")) {
                    (Some(encoded), None) => BASE64
                        .decode(encoded)
                        .map_err(|_| AccountFilesError::Invalid("content_base64 is not base64", crate::cause!()))?,
                    (None, Some(text)) => text.as_bytes().to_vec(),
                    _ => {
                        return Err(AccountFilesError::Invalid(
                            "exactly one of content_base64 or text is required",
                         crate::cause!()));
                    }
                };
                let media_type = field("media_type")
                    .unwrap_or("application/octet-stream")
                    .to_owned();
                let naming = naming(&input)?;
                let origins = self.origins()?;
                self.write_file_expecting(name, &bytes, &media_type, &origins, naming)
            })(),
            "write_file_start" => (|| {
                let upload_id = field("upload_id")
                    .ok_or(AccountFilesError::Invalid("upload_id is required", crate::cause!()))?;
                let name = field("name").ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))?;
                let byte_length = match input.get("length_known") {
                    Some(Value::Bool(false)) => {
                        if input
                            .get("byte_length")
                            .is_some_and(|value| !value.is_null())
                        {
                            return Err(AccountFilesError::Invalid(
                                "byte_length must be omitted when length_known is false",
                             crate::cause!()));
                        }
                        None
                    }
                    Some(Value::Bool(true)) => {
                        Some(number("byte_length").ok_or(AccountFilesError::Invalid(
                            "byte_length is required when length_known is true",
                         crate::cause!()))?)
                    }
                    Some(_) => {
                        return Err(AccountFilesError::Invalid("length_known must be a boolean", crate::cause!()));
                    }
                    None => Some(
                        number("byte_length")
                            .ok_or(AccountFilesError::Invalid("byte_length is required", crate::cause!()))?,
                    ),
                };
                let media_type = field("media_type").unwrap_or("application/octet-stream");
                let app = match input.get("app") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(app)) => Some(app.as_str()),
                    _ => {
                        return Err(AccountFilesError::Invalid(
                            "app attribution must be a string",
                         crate::cause!()));
                    }
                };
                let naming = naming(&input)?;
                self.write_file_start_named(upload_id, name, byte_length, media_type, app, naming)
            })(),
            "write_file_piece" => (|| {
                let upload_id = field("upload_id")
                    .ok_or(AccountFilesError::Invalid("upload_id is required", crate::cause!()))?;
                let name = field("name").ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))?;
                let offset =
                    number("offset").ok_or(AccountFilesError::Invalid("offset is required", crate::cause!()))?;
                let bytes = match (field("content_base64"), input.get("content_file")) {
                    (Some(encoded), None) => write::decode_piece(encoded)?,
                    (None, Some(named)) => {
                        let results = self.control.byte_results.as_ref().ok_or(AccountFilesError::Invalid(
                            "a content_file piece needs this run's own folder: this run has none", crate::cause!()))?;
                        write::take_piece_file(&results.root, named)?
                    }
                    _ => return Err(AccountFilesError::Invalid("a piece is content_base64 or content_file, exactly one", crate::cause!())),
                };
                self.write_file_piece(upload_id, name, offset, &bytes)
            })(),
            "write_file_finish" => (|| {
                let upload_id = field("upload_id")
                    .ok_or(AccountFilesError::Invalid("upload_id is required", crate::cause!()))?;
                let name = field("name").ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))?;
                self.write_file_finish_expecting(upload_id, name, field("identity"))
            })(),
            "write_file_described_spans" => (|| {
                let upload_id = field("upload_id")
                    .ok_or(AccountFilesError::Invalid("upload_id is required", crate::cause!()))?;
                let name = field("name").ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))?;
                let spans = input.get("spans").and_then(Value::as_array)
                    .ok_or(AccountFilesError::Invalid("spans is required", crate::cause!()))?;
                self.write_described_spans(upload_id, name, spans)
            })(),
            "read_file_described_spans" => (|| {
                let upload_id = field("upload_id")
                    .ok_or(AccountFilesError::Invalid("upload_id is required", crate::cause!()))?;
                self.read_described_spans(upload_id)
            })(),
            "write_file_cancel" => (|| {
                let upload_id = field("upload_id")
                    .ok_or(AccountFilesError::Invalid("upload_id is required", crate::cause!()))?;
                let name = field("name").ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))?;
                self.write_file_cancel(upload_id, name)
            })(),
            "find_names" => field("prefix")
                .ok_or(AccountFilesError::Invalid("prefix is required", crate::cause!()))
                .and_then(|prefix| {
                    self.find_names(
                        prefix,
                        field("after"),
                        number("limit").map(|limit| limit as usize),
                    )
                }),
            "recent_files" => self.recent_files(number("limit"), field("before")),
            "record_file_use" => match (field("file"), field("kind")) {
                (Some(file), Some(kind)) => self.record_file_use(file, kind),
                _ => Err(AccountFilesError::Invalid(
                    "say which file this was and what happened",
                 crate::cause!())),
            },
            "set_file_facts" => match (field("identity"), input.get("facts")) {
                // Old src/file-tools.mjs:135: the results merge of kind `facts`; read back by read_file_results.
                (Some(identity), Some(facts)) => account_routes::Files::shipped()
                    .ok_or(AccountFilesError::Records(
                        crate::cause!(crate::store::Error::Unavailable),
                     crate::cause!()))
                    .and_then(|files| {
                        self.merge_file_result(
                            identity,
                            &files.facts().kind,
                            facts,
                            field("produced_by"),
                            false,
                        )
                    }),
                _ => Err(AccountFilesError::Invalid(
                    "identity and facts are required",
                 crate::cause!())),
            },
            "list_set_aside" => self.list_tree(
                &SET_ASIDE,
                field("folder"),
                field("after"),
                number("limit").map(|limit| limit as usize),
            ),
            "move_names" | "copy_names" | "set_aside" | "put_back" => (|| {
                let required = |name: &'static str| {
                    field(name).ok_or(AccountFilesError::Invalid(
                        "from and to, or name, are required",
                     crate::cause!()))
                };
                let (from, to, kept, source, target) = match tool {
                    "move_names" => (required("from")?, required("to")?, false, &LIVE, &LIVE),
                    "copy_names" => (required("from")?, required("to")?, true, &LIVE, &LIVE),
                    "set_aside" => (
                        required("name")?,
                        required("name")?,
                        false,
                        &LIVE,
                        &SET_ASIDE,
                    ),
                    _ => (
                        required("name")?,
                        required("name")?,
                        false,
                        &SET_ASIDE,
                        &LIVE,
                    ),
                };
                let limit = number("limit").map(|limit| limit as usize);
                let expected = input.get("expected_version").map(|version| {
                    version.as_i64().ok_or(AccountFilesError::Invalid("expected_version is a whole number", crate::cause!()))
                });
                self.carry_names(
                    names::Carry {
                        source,
                        from,
                        target,
                        to,
                        kept,
                        expected: expected.transpose()?.filter(|_| !kept),
                    },
                    field("after"),
                    limit,
                )
            })(),
            "forget_set_aside" => field("name")
                .ok_or(AccountFilesError::Invalid("name is required", crate::cause!()))
                .and_then(|name| {
                    self.forget_set_aside(
                        name,
                        field("after"),
                        number("limit").map(|limit| limit as usize),
                    )
                }),
            "retire_names" => match input.get("names").and_then(Value::as_array) {
                Some(rows) => self.retire_names(rows),
                None => Err(AccountFilesError::Invalid(settings::word("retire_list"), crate::cause!())),
            },
            "queue_release" => self.queue_release(number("limit").map(|limit| limit as usize)),
            "release_gone_bytes" => {
                self.release_gone_bytes(number("limit").map(|limit| limit as usize))
            }
            "list_released" => {
                self.list_released(field("after"), number("limit").map(|limit| limit as usize))
            }
            "record_file_results" => match input.get("results").and_then(Value::as_array) {
                Some(items) => self.record_file_results(items),
                None => Err(AccountFilesError::Invalid(settings::word(
                    "result_write_list",
                ), crate::cause!())),
            },
            "read_file_results" => field("identity")
                .ok_or(AccountFilesError::Invalid(settings::word(
                    "result_identity",
                ), crate::cause!()))
                .and_then(|identity| {
                    self.read_file_results(identity, field("kind"), field("caller"))
                }),
            "read_file_result_fields" => (|| {
                let identity = field("identity").ok_or(AccountFilesError::Invalid(
                    settings::word("result_identity"),
                 crate::cause!()))?;
                let kind = field("kind")
                    .ok_or(AccountFilesError::Invalid(settings::word("result_kind"), crate::cause!()))?;
                let fields: Option<Vec<&str>> = input
                    .get("fields")
                    .and_then(Value::as_array)
                    .map(|fields| fields.iter().filter_map(Value::as_str).collect());
                let fields = fields
                    .filter(|named| Some(named.len()) == input["fields"].as_array().map(Vec::len))
                    .ok_or(AccountFilesError::Invalid(settings::word("result_fields"), crate::cause!()))?;
                self.read_file_result_fields(identity, kind, &fields, field("caller"))
            })(),
            "list_file_results" => self.list_file_results(
                field("kind"),
                field("after"),
                number("limit").map(|limit| limit as usize),
                field("caller"),
            ),
            "read_file_results_many" => (|| {
                let kind = field("kind")
                    .ok_or(AccountFilesError::Invalid(settings::word("result_many"), crate::cause!()))?;
                let identities: Vec<&str> = input
                    .get("identities")
                    .and_then(Value::as_array)
                    .ok_or(AccountFilesError::Invalid(settings::word("result_many"), crate::cause!()))?
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                self.read_file_results_many(&identities, kind, field("caller"))
            })(),
            "merge_file_result" => (|| {
                let identity = field("identity").ok_or(AccountFilesError::Invalid(
                    settings::word("result_identity"),
                 crate::cause!()))?;
                let kind = field("kind")
                    .ok_or(AccountFilesError::Invalid(settings::word("result_kind"), crate::cause!()))?;
                let patch = input
                    .get("value")
                    .ok_or(AccountFilesError::Invalid(settings::word("result_patch"), crate::cause!()))?;
                let only_if_empty = input.get("only_if_empty") == Some(&Value::Bool(true));
                self.merge_file_result(identity, kind, patch, field("produced_by"), only_if_empty)
            })(),
            "remove_file_result" => (|| {
                let identity = field("identity").ok_or(AccountFilesError::Invalid(
                    settings::word("result_identity"),
                 crate::cause!()))?;
                let kind = field("kind")
                    .ok_or(AccountFilesError::Invalid(settings::word("result_kind"), crate::cause!()))?;
                self.remove_file_result(identity, kind)
            })(),
            _ => return None,
        })
    }

    /// The account's origin records (for `write_file`).
    pub fn origins(&self) -> Answer<Vec<(String, Origin)>> {
        let page = self
            .store
            .list_page(ORIGINS, "", MAX_PAGE_ITEMS)?;
        page.items
            .into_iter()
            .map(|record| {
                Ok((
                    record.id,
                    serde_json::from_value(record.value)
                        .map_err(|_| Error::Invalid("invalid origin record", crate::cause!()))?,
                ))
            })
            .collect()
    }
}

/// The contract's file row (`find_file`): the record's facts, its aliases and up to 20 of its names, sorted.
fn file_row(file: &Record) -> Value {
    let value = &file.value;
    let mut names: Vec<&str> = value
        .get("names")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    names.sort_unstable();
    names.truncate(NAMES_SHOWN);
    let mut row = Map::new();
    row.insert("identity".into(), json!(file.id));
    for field in [
        "byte_length",
        "media_type",
        "key",
        "origin",
        "spans",
        "prefix_identity",
        "stored_at",
        "checked_at",
    ] {
        row.insert(
            field.into(),
            value.get(field).cloned().unwrap_or(Value::Null),
        );
    }
    row.insert(
        "aliases".into(),
        value.get("aliases").cloned().unwrap_or_else(|| json!([])),
    );
    row.insert("names".into(), json!(names));
    Value::Object(row)
}

/// The ids as the store takes them.
/// The facts a share keeps of one file of the person's: its identity, name, size and type.
fn shared_facts(found: &Found) -> Answer<Value> {
    let file = &found.file;
    let size = file.value.get("byte_length").and_then(Value::as_u64).ok_or(crate::cause!(Error::Unavailable))?;
    Ok(json!({
        "identity": file.id, "name": found.name.clone().unwrap_or_else(|| file.id.clone()), "byte_length": size,
        "media_type": text(&file.value, "media_type").unwrap_or("application/octet-stream"),
    }))
}

fn refs(ids: &[String]) -> Vec<&str> {
    ids.iter().map(String::as_str).collect()
}

fn text<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value.get(field).and_then(Value::as_str)
}

fn is_text(media_type: &str) -> bool {
    media_type.starts_with("text/") || matches!(media_type, "application/json" | "application/xml" | "application/javascript")
}

/// Add `name` to a file record's `names` unless it is listed already or the list holds `NAMES_LISTED`; true when the
/// record changed and must be written.
fn lists_name(file: &mut Value, name: &str) -> Answer<bool> {
    let names = file
        .get_mut("names")
        .and_then(Value::as_array_mut)
        .ok_or(crate::cause!(Error::Unavailable))?;
    if names.len() >= NAMES_LISTED || names.iter().any(|held| held.as_str() == Some(name)) {
        return Ok(false);
    }
    names.push(json!(name));
    Ok(true)
}

/// One piece of a window (`read_pieces`): its bytes already in hand (a kept copy of its chunk), or a read of the store.
pub(super) enum Piece<'a> {
    InHand(Vec<u8>),
    Read(Read<'a>),
}
impl<'a> Piece<'a> {
    /// A plain store read of `(origin, key, offset, length)`.
    pub(super) fn store(read: (&'a str, &'a str, u64, u64)) -> Self {
        Self::Read(Read { read, keep: None })
    }
}

/// A store read of one piece: `(origin, key, offset, length)`, and, when its bytes are to be kept (`block_copies.rs`), the identity
/// they are kept under and the size of that object, `(identity, size)`.
pub(super) struct Read<'a> {
    pub(super) read: (&'a str, &'a str, u64, u64),
    pub(super) keep: Option<(&'a str, u64)>,
}

/// Where the pieces of one window stand as they are written in order (`read_pieces`): the next piece to write, whether it is being
/// read straight into the destination now, and the pieces in hand ahead of it, held until it is written.
#[derive(Default)]
struct Order {
    next: usize,
    streaming: bool,
    held: BTreeMap<usize, Vec<u8>>,
}

/// One store read of a window. The piece next in order, while no other is being written, is read straight into `out` as it comes
/// (gathered too when it is to be kept, and kept once it has all come); any other is read whole, kept, and held. A refusal for load
/// before its first byte leaves the piece to be read again; once a byte of it is written, any failure ends the window.
fn read_piece(
    objects: &dyn Objects,
    copies: Option<&block_copies::BlockCopies>,
    order: &Mutex<Order>,
    out: &Mutex<&mut (dyn Write + Send)>,
    piece: usize,
    Read { read: (origin, key, offset, length), keep }: &Read<'_>,
) -> Result<(), ObjectError> {
    let lock = || order.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let first = {
        let mut standing = lock();
        let first = standing.next == piece && !standing.streaming;
        standing.streaming |= first;
        first
    };
    if !first {
        let bytes = objects.read(origin, key, *offset, *length)?;
        if bytes.len() as u64 != *length {
            return Err(crate::cause!(ObjectError::RangeNotHonoured));
        }
        if let (Some((identity, size)), Some(copies)) = (keep, copies) {
            copies.keep(identity, *size, *offset, &bytes);
        }
        let mut standing = lock();
        standing.held.insert(piece, bytes);
        return write_held(&mut standing, out);
    }
    let (read, written, whole) = {
        let mut held_out = out.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut cut = Cut { out: &mut **held_out, written: 0, whole: (keep.is_some() && copies.is_some()).then(|| Vec::with_capacity(*length as usize)) };
        let read = objects.read_into(origin, key, *offset, *length, &mut cut);
        (read, cut.written, cut.whole)
    };
    let mut standing = lock();
    standing.streaming = false;
    match read {
        Ok(()) if written == *length => {
            if let (Some((identity, size)), Some(copies), Some(whole)) = (keep, copies, whole) {
                copies.keep(identity, *size, *offset, &whole);
            }
            standing.next += 1;
            write_held(&mut standing, out)
        }
        Err(refusal @ ObjectError::Refused(429 | 503, _)) if written == 0 => Err(refusal),
        Ok(()) | Err(ObjectError::Refused(429 | 503, _)) => Err(crate::cause!(ObjectError::RangeNotHonoured)),
        Err(error) => Err(error),
    }
}

/// Write every held piece that is next in order, while no piece is being read straight into `out`.
fn write_held(standing: &mut Order, out: &Mutex<&mut (dyn Write + Send)>) -> Result<(), ObjectError> {
    while !standing.streaming {
        let Some(bytes) = standing.held.remove(&standing.next) else { break };
        let mut held_out = out.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        held_out.write_all(&bytes).map_err(|error| ObjectError::Unavailable(format!("out: {error}"), crate::cause!()))?;
        standing.next += 1;
    }
    Ok(())
}

/// A raw span's file: the first bytes written to it give the call's answer, then every byte after them goes on into it.
struct AnswerAtFirstByte<'a> {
    file: std::fs::File,
    answer: Option<(&'a Value, &'a (dyn Fn(&Value) + Send + Sync))>,
}
impl Write for AnswerAtFirstByte<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let wrote = self.file.write(bytes)?;
        if let Some((answer, answer_now)) = self.answer.take().filter(|_| wrote > 0) {
            answer_now(answer);
        }
        Ok(wrote)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// A store read on its way to a destination: every byte goes on to `out` as it comes and is counted in `written`; a read whose
/// bytes are to be kept is also gathered whole in `whole`.
struct Cut<'a> {
    out: &'a mut dyn Write,
    written: u64,
    whole: Option<Vec<u8>>,
}
impl Write for Cut<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.out.write_all(bytes)?;
        self.written += bytes.len() as u64;
        if let Some(whole) = &mut self.whole {
            whole.extend_from_slice(bytes);
        }
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.out.flush()
    }
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// How many checked span pages this process keeps (`AccountFiles::append_page`); the oldest is let go first. A page is at most
/// 256 spans, a few tens of KiB.
const KEPT_PAGE_COUNT: usize = 4096;

type PageKey = (String, u64, u64);

/// The checked span pages this process has read, by (page id, span count, file size), oldest first out.
#[derive(Default)]
struct KeptPages {
    pages: HashMap<PageKey, Arc<(Record, Vec<paged_spans::Span>)>>,
    order: std::collections::VecDeque<PageKey>,
}

impl KeptPages {
    fn get(&mut self, key: &PageKey) -> Option<Arc<(Record, Vec<paged_spans::Span>)>> {
        self.pages.get(key).cloned()
    }

    fn keep(&mut self, key: PageKey, page: Arc<(Record, Vec<paged_spans::Span>)>) {
        if self.pages.insert(key.clone(), page).is_none() {
            self.order.push_back(key);
        }
        while self.order.len() > KEPT_PAGE_COUNT {
            if let Some(oldest) = self.order.pop_front() {
                self.pages.remove(&oldest);
            }
        }
    }
}

/// The file record a span asked by identity reads: kept by this process for `read.kept_facts_seconds` (a file's record names its
/// bytes by identity, so it holds the same size and layout; a name is always looked up). Why: each span asked the rows for it
/// across the ocean, one of the three or four round trips every span paid before its first byte (Dec 2 2026, 0.75 to 0.9 s a span
/// with its bytes in this computer's copies).
/// Kept by the rows they were read from (the store's own allocation, kept alive beside the record so its address names no other),
/// the account and the identity.
type FactKey = (usize, String, String);
type KeptFiles = HashMap<FactKey, (Store, Record, Instant)>;
const KEPT_FILE_COUNT: usize = 4096;

fn kept_files() -> &'static Mutex<KeptFiles> {
    static KEPT: OnceLock<Mutex<KeptFiles>> = OnceLock::new();
    KEPT.get_or_init(Mutex::default)
}

impl AccountFiles {
    fn span_file(&self, name_or_identity: &str) -> Answer<Record> {
        let keep = Duration::from_secs(settings::settings().read.kept_facts_seconds);
        let by_identity = name_or_identity.starts_with("1f:") || name_or_identity.starts_with("12:");
        let key = (Arc::as_ptr(&self.store).cast::<()>() as usize, self.account.clone(), name_or_identity.to_owned());
        if by_identity && !keep.is_zero() {
            let kept = kept_files().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((_, file, _)) = kept.get(&key).filter(|(_, _, at)| at.elapsed() < keep) {
                return Ok(file.clone());
            }
        }
        let file = self.resolve(name_or_identity)?.file;
        if by_identity && !keep.is_zero() {
            let mut kept = kept_files().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if kept.len() >= KEPT_FILE_COUNT {
                kept.retain(|_, (_, _, at)| at.elapsed() < keep);
                if kept.len() >= KEPT_FILE_COUNT {
                    kept.clear();
                }
            }
            kept.insert(key, (self.store.clone(), file.clone(), Instant::now()));
        }
        Ok(file)
    }
}

fn kept_pages() -> &'static Mutex<KeptPages> {
    static KEPT: OnceLock<Mutex<KeptPages>> = OnceLock::new();
    KEPT.get_or_init(Mutex::default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A store whose every read takes a while and says how many reads were in flight together; a key named `bad` is refused.
    #[derive(Default)]
    struct Slow {
        now: AtomicUsize,
        most: AtomicUsize,
        started: AtomicUsize,
    }
    struct SlowPort(Arc<Slow>);
    impl Objects for SlowPort {
        fn set_control(&mut self, _: CallControl) {}
        fn read(&self, _: &str, key: &str, _: u64, length: u64) -> Result<Vec<u8>, ObjectError> {
            self.0.started.fetch_add(1, Ordering::SeqCst);
            let now = self.0.now.fetch_add(1, Ordering::SeqCst) + 1;
            self.0.most.fetch_max(now, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(20));
            self.0.now.fetch_sub(1, Ordering::SeqCst);
            if key == "bad" {
                return Err(ObjectError::Refused(403, crate::cause!()));
            }
            Ok(vec![key.len() as u8; length as usize])
        }
        fn write(&self, _: &str, _: &str, _: &[u8], _: &str) -> Result<(), ObjectError> {
            Ok(())
        }
        fn write_stream(&self, _: &str, _: &str, _: objects::Body<'_>, _: &str) -> Result<(), ObjectError> {
            Ok(())
        }
        fn stat(&self, _: &str, _: &str) -> Result<Option<objects::Stat>, ObjectError> {
            Ok(None)
        }
        fn list(&self, _: &str, _: &str, _: &str, _: usize) -> Result<objects::Listing, ObjectError> {
            Ok(objects::Listing::default())
        }
    }

    fn files(slow: &Arc<Slow>) -> AccountFiles {
        AccountFiles::with_objects(Arc::new(crate::store::SqlStore::memory().unwrap()), "a", Box::new(SlowPort(slow.clone())))
    }

    /// A store that refuses (HTTP 503) any read that starts while more than `takes` are in flight.
    struct Loaded {
        slow: Arc<Slow>,
        takes: usize,
    }
    impl Objects for Loaded {
        fn set_control(&mut self, _: CallControl) {}
        fn read(&self, origin: &str, key: &str, offset: u64, length: u64) -> Result<Vec<u8>, ObjectError> {
            if self.slow.now.load(Ordering::SeqCst) >= self.takes {
                return Err(ObjectError::Refused(503, crate::cause!()));
            }
            SlowPort(self.slow.clone()).read(origin, key, offset, length)
        }
        fn write(&self, _: &str, _: &str, _: &[u8], _: &str) -> Result<(), ObjectError> {
            Ok(())
        }
        fn write_stream(&self, _: &str, _: &str, _: objects::Body<'_>, _: &str) -> Result<(), ObjectError> {
            Ok(())
        }
        fn stat(&self, _: &str, _: &str) -> Result<Option<objects::Stat>, ObjectError> {
            Ok(None)
        }
        fn list(&self, _: &str, _: &str, _: &str, _: usize) -> Result<objects::Listing, ObjectError> {
            Ok(objects::Listing::default())
        }
    }

    /// A read on its way passes on every byte as it comes, and gathers the whole read when it is to be kept.
    #[test]
    fn a_cut_passes_on_every_byte_as_it_comes_and_gathers_what_is_kept() {
        let mut out = Vec::new();
        let mut cut = Cut { out: &mut out, written: 0, whole: Some(Vec::new()) };
        for piece in [&[0u8, 1][..], &[2, 3, 4], &[5, 6, 7, 8, 9]] {
            cut.write_all(piece).unwrap();
        }
        let (written, whole) = (cut.written, cut.whole);
        assert_eq!((written, whole), (10, Some((0..10).collect())));
        assert_eq!(out, (0..10).collect::<Vec<u8>>());
    }

    fn stores<'a>(wanted: &[(&'a str, &'a str, u64, u64)]) -> Vec<Piece<'a>> {
        wanted.iter().copied().map(Piece::store).collect()
    }

    /// Pieces in hand and pieces read are written in the order asked, whichever comes first.
    #[test]
    fn pieces_in_hand_and_pieces_read_are_written_in_the_order_asked() {
        let slow = Arc::new(Slow::default());
        let pieces = vec![Piece::store(("o", "k", 0, 2)), Piece::InHand(vec![9, 9]), Piece::store(("o", "kkk", 0, 1)), Piece::InHand(vec![8])];
        let mut bytes = Vec::new();
        files(&slow).read_pieces(pieces, &mut bytes).unwrap();
        assert_eq!(bytes, vec![1, 1, 9, 9, 3, 8]);
    }

    fn keys(count: usize) -> Vec<String> {
        (1..=count).map(|n| "k".repeat(n)).collect()
    }

    #[test]
    fn every_piece_of_a_window_is_in_flight_together_when_the_store_refuses_nothing_and_they_come_back_in_order() {
        let slow = Arc::new(Slow::default());
        let keys = keys(40);
        let wanted: Vec<(&str, &str, u64, u64)> = keys.iter().map(|key| ("o", key.as_str(), 0, 3)).collect();
        let ceiling = std::sync::atomic::AtomicUsize::new(usize::MAX);
        let mut bytes = Vec::new();
        files(&slow).read_pieces_under(&ceiling, stores(&wanted), &mut bytes).unwrap();
        assert_eq!(bytes, (1..=40u8).flat_map(|piece| [piece; 3]).collect::<Vec<_>>(), "in the order asked");
        assert!(slow.most.load(Ordering::SeqCst) > 8, "{} reads were in flight together", slow.most.load(Ordering::SeqCst));
        assert_eq!(ceiling.load(Ordering::SeqCst), usize::MAX, "nothing was refused, so nothing is limited");
    }

    #[test]
    fn a_store_that_refuses_for_load_sets_the_ceiling_the_window_still_completes_and_clean_windows_give_it_back() {
        let slow = Arc::new(Slow::default());
        let keys = keys(60);
        let wanted: Vec<(&str, &str, u64, u64)> = keys.iter().map(|key| ("o", key.as_str(), 0, 2)).collect();
        let ceiling = std::sync::atomic::AtomicUsize::new(usize::MAX);
        let files = AccountFiles::with_objects(Arc::new(crate::store::SqlStore::memory().unwrap()), "a", Box::new(Loaded { slow: slow.clone(), takes: 6 }));
        let mut bytes = Vec::new();
        files.read_pieces_under(&ceiling, stores(&wanted), &mut bytes).unwrap();
        assert_eq!(bytes, (1..=60u8).flat_map(|piece| [piece; 2]).collect::<Vec<_>>(), "every piece, in order");
        let set = ceiling.load(Ordering::SeqCst);
        assert!((1..=7).contains(&set), "the ceiling is what the store showed it takes: {set}");
        let before = set;
        files.read_pieces_under(&ceiling, stores(&wanted), &mut Vec::new()).unwrap();
        assert!(ceiling.load(Ordering::SeqCst) >= before.min(6), "a window at the ceiling does not lower it");
    }

    #[test]
    fn a_piece_the_store_refuses_for_any_other_reason_fails_the_whole_window() {
        let slow = Arc::new(Slow::default());
        let mut keys = keys(200);
        keys[0] = "bad".into();
        let wanted: Vec<(&str, &str, u64, u64)> = keys.iter().map(|key| ("o", key.as_str(), 0, 1)).collect();
        let ceiling = std::sync::atomic::AtomicUsize::new(usize::MAX);
        assert!(files(&slow).read_pieces_under(&ceiling, stores(&wanted), &mut Vec::new()).is_err());
        assert_eq!(ceiling.load(Ordering::SeqCst), usize::MAX, "a refusal that is not about load limits nothing");
    }

    #[test]
    fn one_piece_is_read_on_the_calling_thread() {
        let slow = Arc::new(Slow::default());
        let mut bytes = Vec::new();
        files(&slow).read_pieces(vec![Piece::store(("o", "kk", 0, 4))], &mut bytes).unwrap();
        assert_eq!(bytes, vec![2u8; 4]);
        assert_eq!(slow.most.load(Ordering::SeqCst), 1);
    }
}

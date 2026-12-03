// src/account_files/block_copies.rs
//
// Purpose: The copies of Files bytes this computer keeps, between the person's byte store and every reader, so a byte crosses the
// wire from the store at most once per computer while its copy is kept. Bytes are kept by the identity of the object they are read
// from (a chunk object's `1f:` id, or the identity of a file kept as one object) and by aligned block: the block `k` of an identity
// holds bytes of `[k * block_bytes, (k + 1) * block_bytes)`. The identity names its bytes, so a copy is never stale: it can only be
// there or not. Both roads read here, because both reach the store through the one place a window's bytes are read
// (`AccountFiles::read_wanted`, under `read_range_into`): the engine's Files program and `live-namespace serve-reads`
// (`account_routes.rs` `open_counted`).
//
// Non-Negotiable Invariants:
// - A first read asks the store for the bytes asked and no more, and nothing kept is asked for again. A block holds the runs of
//   bytes read in it so far, not necessarily the whole block: a read asks the store only for the parts of its range no run holds,
//   and its block then holds the union of its runs and what was fetched. So no read is ever widened to a block (Dec 2 2026,
//   02344b5c8: whole 32 MiB chunk fills for small ranges sent about 501 GB), and a repeat or an overlap asks for nothing kept.
// - A copy is never a wrong answer. Each block file starts with its runs and the BLAKE3 of their bytes; it is written to a part
//   file, synced and renamed over its name, so a reader sees a whole old copy or a whole new one, and a new one holds every run of
//   the old. A file whose length is not its header's runs, or whose bytes do not hash to its header (checked the first time this
//   process reads it), is removed and read from the store.
// - Bounded by DATA (`settings.json` `block_copies`): `most_bytes` is a hard bound on the bytes of every block file in the folder
//   (each counted by the 4 KiB units the disk gives it, a file being written included); the floor is the free space of the disk
//   the copies never take, this computer's own reserve read from its engine's report (`engine_reports`, its
//   `report.keep_free_bytes`, read again at most every `free_check_seconds`) plus `most_bytes`, so the copies can never take the
//   free space the engine keeps for its own work, with room for a whole set of copies besides: one number, the engine's, read and
//   never copied (Dec 2 2026: the copies' own floor of 20 GiB sat under the engine's 40 GiB reserve, the copies grew into it, and
//   every copying Files read on the Mac was refused). Before a copy is written the copies give back the least recently used blocks until the disk keeps
//   the floor after the write (or the copy is not written), and a read gives them back when the disk falls under the floor because
//   something else filled it (checked at most every `free_check_seconds`). `most_bytes` 0 keeps no copies.
// - One fetch per missing block. A read claims every block it will fetch before it asks the store; a second read that needs a block
//   claimed by another waits until the claim ends (its copy is then kept, or the first read failed) and plans again, so two readers
//   of the same missing bytes fetch them once. A wait longer than the store's own idle bound (`transfer.idle_seconds`) reads its
//   bytes from the store without keeping them, so a stuck read never holds another for longer than a store request could.
// - It survives a restart: the folder is the index. Opening reads each block file's name and header; the least recently used order
//   is the files' modification times (a hit sets its file's time). A file whose name is not a block of this block size (a part left
//   by a run that stopped, or a block of another `block_bytes`) is removed.
// - The copy never grants access. It sits below every access check (`read_range_into` is reached only after the call's rights and
//   byte admission); a hit answers only bytes the caller was already allowed to read. A failure to make or write a copy (no folder,
//   a full disk) is never a failure of the read: the bytes come from the store.
// - No special host: the folder is in each program's own state folder, owner-only, per computer. Nothing is shared between
//   computers; each warms its own.
//
// Key Concepts:
// - `Want`: one object range a window wants. `plan`: the window as pieces in order, each bytes in hand from a copy or one store
//   read of a missing range, with the claims of the blocks it fetches. `keep`: file a fetched range into its blocks.
// - A block file: the count of its runs, each run's start and end in the block (all u64, little-endian), the BLAKE3 of the runs'
//   bytes, then those bytes, run after run. Its runs are in order, apart (two runs that meet are one) and inside the block.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use super::{counters::Registry, objects::MAX_RANGE_BYTES, Piece, Read};
use crate::tool_runs::os::{Open, OwnerFiles, This};
use content_crypto::advanced::blake3;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, Instant, SystemTime},
};

/// `settings.json` `block_copies`.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// The folder in the state folder the copies are kept in.
    pub folder: String,
    /// The most bytes all block files may hold together (0: no copies are kept).
    pub most_bytes: u64,
    /// The files this computer's engines report themselves in (each under the home folder, a `*` part for any folder there): the
    /// floor is the largest `report.keep_free_bytes` plus `most_bytes`, and `most_bytes` alone where none reads (no engine).
    pub engine_reports: Vec<String>,
    /// The floor where no `engine_reports` are named (a test's own): never in DATA.
    #[serde(skip)]
    pub free_bytes_floor: u64,
    /// The size of one block: block `k` of an identity holds bytes of `[k * block_bytes, (k + 1) * block_bytes)`.
    pub block_bytes: u64,
    /// The longest a read goes without checking the disk's free bytes against the floor (and reading the engine's report again).
    pub free_check_seconds: u64,
    /// The longest a hold lasts after its holder last read through it, when it is never released (a reader that stopped).
    pub hold_seconds: u64,
}

/// The unit a disk gives a file (APFS and ext4 both allocate 4 KiB blocks), so a file of one byte is counted as what it takes.
const ALLOCATION_BYTES: u64 = 4096;

/// One block: the identity of the object its bytes are read from and its index.
type Key = (String, u64);

/// What the disk has free for the folder (`This::free_bytes`; a test gives its own).
pub type FreeBytes = Arc<dyn Fn(&Path) -> Option<u64> + Send + Sync>;

/// Runs of bytes `[lo, hi)` in a block, in order and apart.
type Runs = Vec<(u64, u64)>;

struct Entry {
    /// The runs the file holds.
    runs: Runs,
    /// The bytes it is counted as (`charged`).
    charged: u64,
    /// Its place in the use order.
    seq: u64,
    /// Whether this process has hashed the file (a copy it wrote is).
    verified: bool,
}

#[derive(Default)]
struct State {
    held: HashMap<Key, Entry>,
    /// Use order: sequence number to block, the smallest is the least recently used.
    order: BTreeMap<u64, Key>,
    /// The bytes counted for every block file, and for every file being written.
    bytes: u64,
    seq: u64,
    /// Blocks a read is fetching now.
    claimed: HashSet<Key>,
    /// Blocks being written now (`keep_block`): the pieces of one window are read at once, and two of them can fall in one block.
    writing: HashSet<Key>,
    /// When the free bytes were last checked against the floor by a read.
    free_checked: Option<Instant>,
    /// Holds by holder: the blocks a reader read through while holding (`plan` with a holder) and when it last read.
    holds: HashMap<String, Hold>,
    /// How many holds name each block: a block named by any is never given back to make room (`reserve`), only under the floor.
    holders_of: HashMap<Key, usize>,
}

/// One holder's blocks: every block its reads touched while it held, kept until it releases them or `hold_seconds` pass unused.
struct Hold {
    keys: HashSet<Key>,
    touched: Instant,
}

/// This computer's own reserve, as its engines report it: the largest `report.keep_free_bytes` of the files `reports` name (under
/// the home folder; a part that is `*` stands for every folder there, so no product is named), None when none reads.
pub fn engine_reserve(reports: &[String]) -> Option<u64> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let mut most: Option<u64> = None;
    for report in reports {
        let mut places = vec![home.clone()];
        for part in Path::new(report).components() {
            let part = part.as_os_str();
            places = if part == "*" {
                places.iter().flat_map(|place| std::fs::read_dir(place).into_iter().flatten().flatten().map(|item| item.path())).collect()
            } else {
                places.into_iter().map(|place| place.join(part)).collect()
            };
        }
        for place in places {
            let Ok(text) = std::fs::read(&place) else { continue };
            let reserve = serde_json::from_slice::<serde_json::Value>(&text).ok()
                .and_then(|report| report.pointer("/report/keep_free_bytes").and_then(serde_json::Value::as_u64));
            if let Some(reserve) = reserve {
                most = Some(most.map_or(reserve, |most| most.max(reserve)));
            }
        }
    }
    most
}

/// The block copies of one folder.
pub struct BlockCopies {
    folder: PathBuf,
    settings: Settings,
    free: FreeBytes,
    /// The floor and when it was last read (`floor`).
    floor_read: Mutex<Option<(Instant, u64)>>,
    state: Mutex<State>,
    /// Told whenever claims end and whenever a block is written.
    released: Condvar,
    /// Bytes answered from copies, and bytes written into them (`counters.rs`).
    answered: Arc<AtomicU64>,
    kept: Arc<AtomicU64>,
}

/// One object range a window wants (`AccountFiles::read_wanted`): the identity its bytes are kept under (None: they are read from
/// the store and never kept), the object's size, where it is kept, and `length` bytes from `from` in it.
#[derive(Clone, Copy)]
pub(super) struct Want<'a> {
    pub identity: Option<&'a str>,
    pub size: u64,
    pub origin: &'a str,
    pub key: &'a str,
    pub from: u64,
    pub length: u64,
}

impl<'a> Want<'a> {
    /// The whole range as one store read, kept nowhere.
    pub(super) fn store(&self) -> Piece<'a> {
        Piece::store((self.origin, self.key, self.from, self.length))
    }
}

/// The blocks one window claimed; they are let go when it is dropped, after the window's reads (and their keeps) are done.
pub(super) struct Claims<'c> {
    copies: &'c BlockCopies,
    keys: Vec<Key>,
}

impl Drop for Claims<'_> {
    fn drop(&mut self) {
        if self.keys.is_empty() {
            return;
        }
        let mut state = self.copies.lock();
        for key in &self.keys {
            state.claimed.remove(key);
        }
        drop(state);
        self.copies.released.notify_all();
    }
}

/// One part of a window, in order: bytes `[from, to)` of an object a copy holds (block `key`), or bytes to read from the store,
/// kept when the read claimed their block.
enum Part {
    Held { key: Key, from: u64, to: u64 },
    Missing { want: usize, from: u64, to: u64, keep: bool },
}

/// `<code>:<64 lowercase hex>` (a Files identity: `1f` BLAKE3, `12` SHA-256) as the stem of a file name, `<code><hex>`.
fn stem_of(identity: &str) -> Option<String> {
    let (code, digest) = identity.split_once(':')?;
    let hex = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    (code.len() == 2 && digest.len() == 64 && hex(code) && hex(digest)).then(|| format!("{code}{digest}"))
}

fn charged(file_bytes: u64) -> u64 {
    file_bytes.div_ceil(ALLOCATION_BYTES) * ALLOCATION_BYTES
}

/// The bytes before the runs' bytes in a block file of `count` runs.
fn head_bytes(count: usize) -> u64 {
    8 + 16 * count as u64 + 32
}

/// A block file of `runs` holding `payload` (their bytes, run after run).
fn block_file(runs: &[(u64, u64)], payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(head_bytes(runs.len()) as usize + payload.len());
    bytes.extend_from_slice(&(runs.len() as u64).to_le_bytes());
    for (lo, hi) in runs {
        bytes.extend_from_slice(&lo.to_le_bytes());
        bytes.extend_from_slice(&hi.to_le_bytes());
    }
    bytes.extend_from_slice(blake3::hash(payload).as_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

/// The runs and digest a block file's head names, when they are in order, apart, inside a block of `block_bytes` and the file's
/// length is its head and their bytes.
fn read_head(file: &std::fs::File, block_bytes: u64) -> Option<(Runs, [u8; 32])> {
    let mut count = [0u8; 8];
    This::read_exact_at(file, &mut count, 0).ok()?;
    let count = u64::from_le_bytes(count);
    // Runs are apart, so a block holds at most one run in every two bytes.
    (count >= 1 && count <= block_bytes.div_ceil(2)).then_some(())?;
    let mut head = vec![0u8; head_bytes(count as usize) as usize - 8];
    This::read_exact_at(file, &mut head, 8).ok()?;
    let word = |at: usize| head.get(at..at + 8).and_then(|bytes| bytes.try_into().ok()).map(u64::from_le_bytes);
    let mut runs = Runs::with_capacity(count as usize);
    let mut reach = 0u64;
    for n in 0..count as usize {
        let (lo, hi) = (word(16 * n)?, word(16 * n + 8)?);
        ((n == 0 || lo > reach) && lo < hi && hi <= block_bytes).then_some(())?;
        reach = hi;
        runs.push((lo, hi));
    }
    let digest: [u8; 32] = head.get(16 * count as usize..)?.try_into().ok()?;
    let held: u64 = runs.iter().map(|(lo, hi)| hi - lo).sum();
    (file.metadata().ok()?.len() == head_bytes(runs.len()) + held).then_some((runs, digest))
}

/// The runs and bytes of a block file, when its head is sound and its bytes hash to it.
fn read_block(file: &std::fs::File, block_bytes: u64) -> Option<(Runs, Vec<u8>)> {
    let (runs, digest) = read_head(file, block_bytes)?;
    let mut payload = vec![0u8; runs.iter().map(|(lo, hi)| hi - lo).sum::<u64>() as usize];
    This::read_exact_at(file, &mut payload, head_bytes(runs.len())).ok()?;
    (blake3::hash(&payload).as_bytes() == &digest).then_some((runs, payload))
}

/// Where in the runs' bytes the block's bytes `[from, to)` are, when one run holds them.
fn place_in(runs: &[(u64, u64)], from: u64, to: u64) -> Option<u64> {
    let mut before = 0u64;
    for (lo, hi) in runs {
        if *lo <= from && to <= *hi {
            return Some(before + from - lo);
        }
        before += hi - lo;
    }
    None
}

/// `runs` with `[from, to)` added: in order, apart (runs that overlap or meet are joined).
fn with_run(runs: &[(u64, u64)], from: u64, to: u64) -> Runs {
    let mut all: Runs = runs.to_vec();
    all.push((from, to));
    all.sort_unstable();
    let mut joined: Runs = Vec::with_capacity(all.len());
    for (lo, hi) in all {
        match joined.last_mut() {
            Some(last) if lo <= last.1 => last.1 = last.1.max(hi),
            _ => joined.push((lo, hi)),
        }
    }
    joined
}

impl BlockCopies {
    /// The copies in `folder` under `settings`, with the disk's free bytes read by `This::free_bytes`. None when `most_bytes` or
    /// `block_bytes` is 0, or the folder cannot be made owner-only: reads then go to the store.
    pub fn open(folder: &Path, settings: Settings) -> Option<Arc<Self>> {
        Self::open_measuring(folder, settings, Arc::new(|path: &Path| This::free_bytes(path).ok()))
    }

    /// `open`, reading the disk's free bytes with `free`.
    pub fn open_measuring(folder: &Path, settings: Settings, free: FreeBytes) -> Option<Arc<Self>> {
        if settings.most_bytes == 0 || settings.block_bytes == 0 {
            return None;
        }
        This::make_folder(folder, 0o700, true).ok().or_else(|| folder.is_dir().then_some(()))?;
        let suffix = format!("-{}-", settings.block_bytes);
        let mut found: Vec<(SystemTime, Key, Entry)> = Vec::new();
        for item in std::fs::read_dir(folder).ok()?.flatten() {
            let name = item.file_name().to_string_lossy().into_owned();
            let path = item.path();
            let Some(key) = Self::key_of_name(&name, &suffix) else {
                // Not a block of this block size: a part left by a run that stopped, or a block of another size.
                let _ = std::fs::remove_file(&path);
                continue;
            };
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            let runs = meta.is_file().then(|| {
                let file = This::open(std::fs::OpenOptions::new().read(true), &path, Open::NO_FOLLOW).ok()?;
                read_head(&file, settings.block_bytes).map(|(runs, _)| runs)
            });
            let Some(runs) = runs.flatten() else {
                let _ = std::fs::remove_file(&path);
                continue;
            };
            let entry = Entry { runs, charged: charged(meta.len()), seq: 0, verified: false };
            found.push((meta.modified().unwrap_or(std::time::UNIX_EPOCH), key, entry));
        }
        found.sort_by(|left, right| left.0.cmp(&right.0));
        let mut state = State::default();
        for (_, key, mut entry) in found {
            state.seq += 1;
            entry.seq = state.seq;
            state.bytes += entry.charged;
            state.order.insert(state.seq, key.clone());
            state.held.insert(key, entry);
        }
        let registry = Registry::global();
        let copies = Self {
            folder: folder.to_owned(),
            settings,
            free,
            floor_read: Mutex::new(None),
            state: Mutex::new(state),
            released: Condvar::new(),
            answered: registry.cell("namespace.copies.bytes.answered"),
            kept: registry.cell("namespace.copies.bytes.kept"),
        };
        {
            // A bound lowered in DATA, or a disk that filled while no run held these copies, is met before the first read.
            let mut state = copies.lock();
            while state.bytes > copies.settings.most_bytes && copies.let_go_oldest(&mut state, false).is_some() {}
            copies.give_back(&mut state, true);
        }
        Some(Arc::new(copies))
    }

    /// The one set of copies of `folder` this process holds, opened with the shipped settings.
    pub fn shared(folder: &Path) -> Option<Arc<Self>> {
        static OPEN: OnceLock<Mutex<HashMap<PathBuf, Option<Arc<BlockCopies>>>>> = OnceLock::new();
        let mut open = OPEN.get_or_init(Default::default).lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        open.entry(folder.to_owned())
            .or_insert_with(|| Self::open(folder, super::settings::settings().block_copies.clone()))
            .clone()
    }

    /// The bytes all block files hold now (as `most_bytes` counts them), how many blocks, and the bound and floor they keep; and
    /// what is held: by holder, the bytes its hold keeps of each recording (`holders`), and by recording, the bytes any hold keeps
    /// (`held_identities`). A block named but not yet kept counts nothing.
    pub fn held(&self) -> serde_json::Value {
        let floor = self.floor();
        let state = self.lock();
        let charged = |key: &Key| state.held.get(key).map_or(0, |entry| entry.charged);
        let held_bytes: u64 = state.holders_of.keys().map(charged).sum();
        let mut held_identities = serde_json::Map::new();
        for key in state.holders_of.keys() {
            let bytes = held_identities.get(&key.0).and_then(serde_json::Value::as_u64).unwrap_or(0) + charged(key);
            held_identities.insert(key.0.clone(), bytes.into());
        }
        let holders: serde_json::Map<String, serde_json::Value> = state.holds.iter().map(|(holder, hold)| {
            let mut by_identity: BTreeMap<&str, u64> = BTreeMap::new();
            for key in &hold.keys {
                *by_identity.entry(&key.0).or_insert(0) += charged(key);
            }
            (holder.clone(), serde_json::json!(by_identity))
        }).collect();
        serde_json::json!({ "bytes": state.bytes, "blocks": state.held.len(), "most_bytes": self.settings.most_bytes,
            "free_bytes_floor": floor, "holds": state.holds.len(), "held_blocks": state.holders_of.len(),
            "held_bytes": held_bytes, "held_identities": held_identities, "holders": holders })
    }

    /// The block a file name `<stem><suffix><index>` names, where `suffix` is `-<block_bytes>-`.
    fn key_of_name(name: &str, suffix: &str) -> Option<Key> {
        let (stem, index_text) = name.split_once(suffix)?;
        let index: u64 = index_text.parse().ok()?;
        let identity = format!("{}:{}", stem.get(..2)?, stem.get(2..)?);
        (stem_of(&identity).as_deref() == Some(stem) && index.to_string() == index_text).then_some((identity, index))
    }

    fn path_of(&self, key: &Key) -> Option<PathBuf> {
        Some(self.folder.join(format!("{}-{}-{}", stem_of(&key.0)?, self.settings.block_bytes, key.1)))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The free bytes of the disk the copies never take: the engine's reserve plus `most_bytes` (`engine_reports`), read again at most
    /// every `free_check_seconds`; a test's own `free_bytes_floor` where no report is named.
    fn floor(&self) -> u64 {
        if self.settings.engine_reports.is_empty() {
            return self.settings.free_bytes_floor;
        }
        let mut read = self.floor_read.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, floor)) = *read {
            if at.elapsed() < Duration::from_secs(self.settings.free_check_seconds) {
                return floor;
            }
        }
        let floor = engine_reserve(&self.settings.engine_reports).unwrap_or(0).saturating_add(self.settings.most_bytes);
        *read = Some((Instant::now(), floor));
        floor
    }

    /// Remove the least recently used block file no hold names (or, with `held_too`, any); the bytes it gave back, or None when
    /// there is none.
    fn let_go_oldest(&self, state: &mut State, held_too: bool) -> Option<u64> {
        let seq = state.order.iter().find(|(_, key)| held_too || !state.holders_of.contains_key(*key)).map(|(seq, _)| *seq)?;
        let key = state.order.remove(&seq)?;
        let entry = state.held.remove(&key)?;
        state.bytes = state.bytes.saturating_sub(entry.charged);
        if let Some(path) = self.path_of(&key) {
            let _ = std::fs::remove_file(path);
        }
        Some(entry.charged)
    }

    /// Forget one block and remove its file.
    fn forget(&self, state: &mut State, key: &Key) {
        if let Some(entry) = state.held.remove(key) {
            state.order.remove(&entry.seq);
            state.bytes = state.bytes.saturating_sub(entry.charged);
        }
        if let Some(path) = self.path_of(key) {
            let _ = std::fs::remove_file(path);
        }
    }

    /// When the disk has less than the floor free, give back the least recently used blocks until it has it again (or none is left).
    /// A read checks at most every `free_check_seconds`; `now` checks at once.
    fn give_back(&self, state: &mut State, now: bool) {
        let due = now || state.free_checked.is_none_or(|at| at.elapsed() >= Duration::from_secs(self.settings.free_check_seconds));
        if !due {
            return;
        }
        state.free_checked = Some(Instant::now());
        let Some(free) = (self.free)(&self.folder) else { return };
        let mut given = 0u64;
        // The floor is absolute: blocks no hold names go first, then held ones.
        let floor = self.floor();
        while free.saturating_add(given) < floor {
            let Some(bytes) = self.let_go_oldest(state, false).or_else(|| self.let_go_oldest(state, true)) else { break };
            given += bytes;
        }
    }

    /// Let go of the holds whose holder has not read through them for `hold_seconds`.
    fn expire_holds(&self, state: &mut State) {
        let most = Duration::from_secs(self.settings.hold_seconds);
        let stale: Vec<String> = state.holds.iter().filter(|(_, hold)| hold.touched.elapsed() > most).map(|(holder, _)| holder.clone()).collect();
        for holder in stale {
            Self::drop_hold(state, &holder);
        }
    }

    fn drop_hold(state: &mut State, holder: &str) -> usize {
        let Some(hold) = state.holds.remove(holder) else { return 0 };
        Self::unname(state, &hold.keys);
        hold.keys.len()
    }

    /// One hold fewer names each of `keys`.
    fn unname<'k>(state: &mut State, keys: impl IntoIterator<Item = &'k Key>) {
        for key in keys {
            if let Some(count) = state.holders_of.get_mut(key) {
                *count -= 1;
                if *count == 0 {
                    state.holders_of.remove(key);
                }
            }
        }
    }

    /// Name every block of `wanted` in `holder`'s hold (the blocks it reads now are kept for it, as they come).
    fn hold(&self, state: &mut State, holder: &str, wanted: &[Want<'_>]) {
        let block = self.settings.block_bytes;
        let hold = state.holds.entry(holder.to_owned()).or_insert_with(|| Hold { keys: HashSet::new(), touched: Instant::now() });
        hold.touched = Instant::now();
        let mut new = Vec::new();
        for want in wanted {
            let Some(identity) = want.identity else { continue };
            if want.length == 0 {
                continue;
            }
            for index in want.from / block..=(want.from + want.length - 1) / block {
                let key = (identity.to_owned(), index);
                if hold.keys.insert(key.clone()) {
                    new.push(key);
                }
            }
        }
        for key in new {
            *state.holders_of.entry(key).or_insert(0) += 1;
        }
    }

    /// Release `holder`'s hold: its blocks may be given back again. The number of blocks it named. With an `identity`, only that
    /// recording's blocks are let go and the hold stays for the rest (and for what the holder reads next), so a reader that goes
    /// through many recordings holds each only until it is done with it. Why (Dec 2 2026): the n x n library reads 39 recordings
    /// (50 GB) under one caller; held whole until the run ended, 6 recordings would have filled the 10 GiB copies with held bytes.
    pub fn release(&self, holder: &str, identity: Option<&str>) -> usize {
        let mut state = self.lock();
        let released = match identity {
            None => Self::drop_hold(&mut state, holder),
            Some(identity) => {
                let let_go: Vec<Key> = state.holds.get_mut(holder).map(|hold| {
                    let keys: Vec<Key> = hold.keys.iter().filter(|key| key.0 == identity).cloned().collect();
                    for key in &keys {
                        hold.keys.remove(key);
                    }
                    keys
                }).unwrap_or_default();
                Self::unname(&mut state, &let_go);
                let_go.len()
            }
        };
        self.released.notify_all();
        released
    }

    /// Room for a new file counted as `bytes`: least recently used blocks are let go until the copies with it stay within
    /// `most_bytes` and the disk keeps `free_bytes_floor` after it is written. The bytes are then counted (the caller writes the
    /// file, and gives them back with `unreserve` if it is not written). False when there can be no such room.
    fn reserve(&self, state: &mut State, bytes: u64) -> bool {
        if bytes > self.settings.most_bytes {
            return false;
        }
        let Some(free) = (self.free)(&self.folder) else { return false };
        let mut given = 0u64;
        // Only blocks no hold names make room: with the rest held, the new bytes are read and not kept (a held block is never
        // given back for another's copy).
        let floor = self.floor();
        while state.bytes + bytes > self.settings.most_bytes || free.saturating_add(given) < floor.saturating_add(bytes) {
            let Some(back) = self.let_go_oldest(state, false) else { return false };
            given += back;
        }
        state.bytes += bytes;
        true
    }

    /// The window `wanted` as pieces in order (bytes in hand from copies, or store reads of what is missing, kept when read), and
    /// the claims of the blocks it fetches, to be dropped after its reads. Waits while another read fetches a block it needs.
    /// With a `holder`, every block of the window is named in its hold first (`hold`), so what it reads stays until it releases it.
    pub(super) fn plan<'a>(&self, wanted: &[Want<'a>], holder: Option<&str>) -> (Vec<Piece<'a>>, Claims<'_>) {
        let wait_until = Instant::now() + Duration::from_secs(super::settings::settings().transfer.idle_seconds);
        {
            let mut state = self.lock();
            self.expire_holds(&mut state);
            if let Some(holder) = holder {
                self.hold(&mut state, holder, wanted);
            }
        }
        loop {
            let mut state = self.lock();
            self.give_back(&mut state, false);
            let parts = self.parts(&state, wanted);
            let mut claims = Claims { copies: self, keys: Vec::new() };
            let mut waits = false;
            for part in &parts {
                if let Part::Missing { want, from, keep: true, .. } = part {
                    let key = (wanted[*want].identity.unwrap_or_default().to_owned(), from / self.settings.block_bytes);
                    if state.claimed.contains(&key) {
                        waits = true;
                    } else if !claims.keys.contains(&key) {
                        claims.keys.push(key);
                    }
                }
            }
            if waits && Instant::now() < wait_until {
                // Nothing is claimed yet: these keys were only noted.
                claims.keys.clear();
                let left = wait_until.saturating_duration_since(Instant::now());
                drop(self.released.wait_timeout(state, left).unwrap_or_else(std::sync::PoisonError::into_inner));
                continue;
            }
            for key in &claims.keys {
                state.claimed.insert(key.clone());
            }
            drop(state);
            // Past the wait, a block still claimed by another read is read from the store and not kept.
            let parts: Vec<Part> = parts
                .into_iter()
                .map(|part| match part {
                    Part::Missing { want, from, to, keep: true } => {
                        let key = (wanted[want].identity.unwrap_or_default().to_owned(), from / self.settings.block_bytes);
                        Part::Missing { want, from, to, keep: claims.keys.contains(&key) }
                    }
                    other => other,
                })
                .collect();
            if let Some(pieces) = self.pieces(wanted, parts) {
                return (pieces, claims);
            }
            // A copy changed or went between the plan and its read: plan again (the claims are let go here).
        }
    }

    /// The parts of every wanted range, in order, as the copies stand.
    fn parts(&self, state: &State, wanted: &[Want<'_>]) -> Vec<Part> {
        let block = self.settings.block_bytes;
        let mut parts = Vec::new();
        let missing = |want, from, to, keep| Part::Missing { want, from, to, keep };
        for (at, want) in wanted.iter().enumerate() {
            let end = want.from + want.length;
            let Some(identity) = want.identity.filter(|identity| stem_of(identity).is_some() && want.length > 0 && end <= want.size) else {
                parts.push(missing(at, want.from, end, false));
                continue;
            };
            for index in want.from / block..end.div_ceil(block) {
                let start = index * block;
                let (from, to) = (want.from.max(start) - start, end.min(start + block) - start);
                let key = (identity.to_owned(), index);
                let mut reach = from;
                for (lo, hi) in state.held.get(&key).map(|entry| entry.runs.as_slice()).unwrap_or_default() {
                    if *hi <= reach {
                        continue;
                    }
                    if *lo >= to {
                        break;
                    }
                    if *lo > reach {
                        parts.push(missing(at, start + reach, start + lo, true));
                    }
                    let held_to = to.min(*hi);
                    parts.push(Part::Held { key: key.clone(), from: start + reach.max(*lo), to: start + held_to });
                    reach = held_to;
                }
                if reach < to {
                    parts.push(missing(at, start + reach, start + to, true));
                }
            }
        }
        parts
    }

    /// The parts as pieces: held parts read from their files (consecutive ones joined), missing parts of one object that meet joined
    /// into one store read of at most `MAX_RANGE_BYTES`. None when a copy could not be read as planned (it is then forgotten).
    fn pieces<'a>(&self, wanted: &[Want<'a>], parts: Vec<Part>) -> Option<Vec<Piece<'a>>> {
        let mut pieces: Vec<Piece<'a>> = Vec::new();
        let mut used: Vec<Key> = Vec::new();
        let mut answered = 0u64;
        for part in parts {
            match part {
                Part::Held { key, from, to } => {
                    let bytes = self.read_held(&key, from, to)?;
                    answered += bytes.len() as u64;
                    used.push(key);
                    match pieces.last_mut() {
                        Some(Piece::InHand(held)) => held.extend_from_slice(&bytes),
                        _ => pieces.push(Piece::InHand(bytes)),
                    }
                }
                Part::Missing { want: at, from, to, keep } => {
                    let want = &wanted[at];
                    let keep = keep.then(|| (want.identity.unwrap_or_default(), want.size));
                    if let Some(Piece::Read(Read { read: (origin, key, offset, length), keep: last_keep })) = pieces.last_mut() {
                        if *origin == want.origin && *key == want.key && *offset + *length == from && *last_keep == keep
                            && *length + (to - from) <= MAX_RANGE_BYTES {
                            *length += to - from;
                            continue;
                        }
                    }
                    pieces.push(Piece::Read(Read { read: (want.origin, want.key, from, to - from), keep }));
                }
            }
        }
        let mut state = self.lock();
        for key in used {
            state.seq += 1;
            let seq = state.seq;
            if let Some(entry) = state.held.get_mut(&key) {
                let old = std::mem::replace(&mut entry.seq, seq);
                state.order.remove(&old);
                state.order.insert(seq, key);
            }
        }
        self.answered.fetch_add(answered, Ordering::Relaxed);
        Some(pieces)
    }

    /// Bytes `[from, to)` of an object from the copy of its block `key` (one run of it holds them; a newer file holds every run of
    /// an older one, so a plan stays good across a keep). The first time this process reads the file its bytes must hash to its
    /// head. A hit sets the file's time (the use order after a restart).
    fn read_held(&self, key: &Key, from: u64, to: u64) -> Option<Vec<u8>> {
        let start = key.1 * self.settings.block_bytes;
        let path = self.path_of(key)?;
        let verified = self.lock().held.get(key).map(|entry| entry.verified)?;
        let (from, to) = (from - start, to - start);
        let read = (|| {
            let file = This::open(std::fs::OpenOptions::new().read(true), &path, Open::NO_FOLLOW).ok()?;
            let part = if verified {
                let (runs, _) = read_head(&file, self.settings.block_bytes)?;
                let at = place_in(&runs, from, to)?;
                let mut part = vec![0u8; (to - from) as usize];
                This::read_exact_at(&file, &mut part, head_bytes(runs.len()) + at).ok()?;
                part
            } else {
                let (runs, payload) = read_block(&file, self.settings.block_bytes)?;
                let at = place_in(&runs, from, to)? as usize;
                payload[at..at + (to - from) as usize].to_vec()
            };
            let _ = file.set_modified(SystemTime::now());
            Some(part)
        })();
        let mut state = self.lock();
        match read {
            Some(part) => {
                if let Some(entry) = state.held.get_mut(key) {
                    entry.verified = true;
                }
                Some(part)
            }
            None => {
                self.forget(&mut state, key);
                None
            }
        }
    }

    /// File `bytes`, read from the store at `at` of the object `identity` of `size` bytes, into its blocks. Called for a store read
    /// that `plan` claimed the blocks of (no other read writes them meanwhile). Each block then holds the union of its runs and the
    /// bytes fetched in it. A copy that cannot be written is simply not kept.
    pub(super) fn keep(&self, identity: &str, size: u64, at: u64, bytes: &[u8]) {
        let block = self.settings.block_bytes;
        let end = at + bytes.len() as u64;
        if bytes.is_empty() || end > size || stem_of(identity).is_none() {
            return;
        }
        for index in at / block..end.div_ceil(block) {
            let start = index * block;
            let (from, to) = (at.max(start), end.min(start + block));
            let fetched = &bytes[(from - at) as usize..(to - at) as usize];
            self.keep_block(&(identity.to_owned(), index), from - start, to - start, fetched);
        }
    }

    fn keep_block(&self, key: &Key, from: u64, to: u64, fetched: &[u8]) {
        let Some(path) = self.path_of(key) else { return };
        {
            let mut state = self.lock();
            while state.writing.contains(key) {
                state = self.released.wait(state).unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            state.writing.insert(key.clone());
        }
        self.write_block(key, &path, from, to, fetched);
        self.lock().writing.remove(key);
        self.released.notify_all();
    }

    /// `keep_block` while it is the one writer of `key`.
    fn write_block(&self, key: &Key, path: &Path, from: u64, to: u64, fetched: &[u8]) {
        let held = self.lock().held.get(key).map(|entry| entry.runs.clone());
        if held.as_deref().is_some_and(|runs| place_in(runs, from, to).is_some()) {
            return;
        }
        // The runs already kept, read back (a file that does not read as it should is replaced by what was fetched).
        let (old_runs, old) = held
            .and_then(|runs| {
                let file = This::open(std::fs::OpenOptions::new().read(true), path, Open::NO_FOLLOW).ok()?;
                read_block(&file, self.settings.block_bytes).filter(|(read, _)| *read == runs)
            })
            .unwrap_or_default();
        let runs = with_run(&old_runs, from, to);
        let mut block = vec![0u8; runs.last().map_or(0, |(_, hi)| *hi) as usize];
        let mut at = 0usize;
        for (lo, hi) in &old_runs {
            let length = (hi - lo) as usize;
            block[*lo as usize..*hi as usize].copy_from_slice(&old[at..at + length]);
            at += length;
        }
        block[from as usize..to as usize].copy_from_slice(fetched);
        let payload: Vec<u8> = runs.iter().flat_map(|(lo, hi)| block[*lo as usize..*hi as usize].iter().copied()).collect();
        let new_charged = charged(head_bytes(runs.len()) + payload.len() as u64);
        {
            let mut state = self.lock();
            // The old copy leaves the use order while it is replaced, so making room never removes it under its writer.
            if let Some(entry) = state.held.get(key) {
                let seq = entry.seq;
                state.order.remove(&seq);
            }
            if !self.reserve(&mut state, new_charged) {
                if let Some(seq) = state.held.get(key).map(|entry| entry.seq) {
                    state.order.insert(seq, key.clone());
                }
                return;
            }
        }
        let part = path.with_file_name(format!("{}.part", path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()));
        let written = (|| {
            let mut file = This::open(std::fs::OpenOptions::new().write(true).create(true).truncate(true), &part, Open::owner_only(0o600)).ok()?;
            file.write_all(&block_file(&runs, &payload)).ok()?;
            file.sync_data().ok()?;
            std::fs::rename(&part, path).ok()
        })();
        let mut state = self.lock();
        let old = state.held.remove(key);
        if let Some(old) = &old {
            state.order.remove(&old.seq);
        }
        if written.is_none() {
            let _ = std::fs::remove_file(&part);
            state.bytes = state.bytes.saturating_sub(new_charged);
            if let Some(old) = old {
                state.order.insert(old.seq, key.clone());
                state.held.insert(key.clone(), old);
            }
            return;
        }
        if let Some(old) = old {
            state.bytes = state.bytes.saturating_sub(old.charged);
        }
        state.seq += 1;
        let seq = state.seq;
        state.order.insert(seq, key.clone());
        state.held.insert(key.clone(), Entry { runs, charged: new_charged, seq, verified: true });
        self.kept.fetch_add(to - from, Ordering::Relaxed);
    }
}

impl super::AccountFiles {
    /// Keep the block copies in `copies` (the state folder's, `BlockCopies::shared`): a window's bytes are then answered from the
    /// copies that hold them, and the store is asked only for what is missing (`read_wanted`).
    pub fn with_block_copies(mut self, copies: Option<Arc<BlockCopies>>) -> Self {
        self.copies = copies;
        self
    }

    /// One window of `wanted` ranges, written to `out` in order (`read_pieces`): from the block copies where they hold the bytes,
    /// the rest from the store, kept as it is read.
    pub(super) fn read_wanted(&self, wanted: &[Want<'_>], out: &mut (dyn std::io::Write + Send)) -> super::Answer<()> {
        let Some(copies) = self.copies.as_deref() else { return self.read_pieces(wanted.iter().map(Want::store).collect(), out) };
        let (pieces, _claims) = copies.plan(wanted, self.control.hold.as_deref());
        self.read_pieces(pieces, out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    const BLOCK: u64 = 1024;

    fn settings(most_bytes: u64) -> Settings {
        Settings { folder: "block-copies".into(), most_bytes, engine_reports: Vec::new(), free_bytes_floor: 0, block_bytes: BLOCK, free_check_seconds: 0,
            hold_seconds: 3600 }
    }
    fn identity(n: u8) -> String {
        format!("1f:{}", blake3::hash(&[n]).to_hex())
    }
    fn object(n: u8, size: usize) -> Vec<u8> {
        (0..size).map(|at| (at as u8).wrapping_mul(31).wrapping_add(n)).collect()
    }
    /// Plan one range of an object and answer it: the bytes, and how many came from the store (read from `bytes`, then kept).
    fn read(copies: &BlockCopies, id: &str, bytes: &[u8], from: u64, length: u64) -> (Vec<u8>, u64) {
        read_holding(copies, id, bytes, from, length, None)
    }
    /// `read`, holding the blocks it reads for `holder`.
    fn read_holding(copies: &BlockCopies, id: &str, bytes: &[u8], from: u64, length: u64, holder: Option<&str>) -> (Vec<u8>, u64) {
        let want = Want { identity: Some(id), size: bytes.len() as u64, origin: "o", key: "k", from, length };
        let (pieces, claims) = copies.plan(&[want], holder);
        let (mut out, mut fetched) = (Vec::new(), 0);
        for piece in pieces {
            match piece {
                Piece::InHand(held) => out.extend_from_slice(&held),
                Piece::Read(Read { read: (_, _, offset, length), keep }) => {
                    let part = &bytes[offset as usize..(offset + length) as usize];
                    fetched += length;
                    if let Some((id, size)) = keep {
                        copies.keep(id, size, offset, part);
                    }
                    out.extend_from_slice(part);
                }
            }
        }
        drop(claims);
        (out, fetched)
    }
    fn on_disk(folder: &Path) -> u64 {
        std::fs::read_dir(folder).unwrap().flatten().map(|item| charged(item.metadata().unwrap().len())).sum()
    }

    /// A reader that holds the blocks it reads finds them all on its second pass, however much others read meanwhile: their
    /// copies are not kept while only held blocks could make room, and its second pass asks the store for nothing. Without the
    /// hold the same pressure gives its blocks back (least recently used) and the second pass reads again. Once released, its
    /// blocks make room again; and under the disk's floor even held blocks go.
    #[test]
    fn a_held_recording_is_read_from_the_store_once_however_many_others_read() {
        let dir = tempfile::tempdir().unwrap();
        let object_bytes = 8 * BLOCK as usize;
        // Each block file of these 1 KiB blocks is counted as one 4 KiB unit: the copies hold 10 blocks.
        let most = 10 * ALLOCATION_BYTES;
        let mine = object(1, object_bytes);
        for hold in [Some("pose-then-describe"), None] {
            let copies = BlockCopies::open(&dir.path().join(format!("c-{}", hold.is_some())), settings(most)).unwrap();
            let (first_pass, read_first) = read_holding(&copies, &identity(1), &mine, 0, object_bytes as u64, hold);
            assert_eq!((first_pass, read_first), (mine.clone(), object_bytes as u64));
            // Others read three times the copies' bound meanwhile.
            for n in 2..5u8 {
                let theirs = object(n, object_bytes);
                assert_eq!(read(&copies, &identity(n), &theirs, 0, object_bytes as u64).0, theirs);
            }
            let (second_pass, read_again) = read_holding(&copies, &identity(1), &mine, 0, object_bytes as u64, hold);
            assert_eq!(second_pass, mine);
            assert!(on_disk(&dir.path().join(format!("c-{}", hold.is_some()))) <= most, "the bound holds");
            if hold.is_some() {
                assert_eq!(read_again, 0, "held: the second pass asks the store for nothing");
                assert_eq!(copies.held()["held_blocks"], 8);
                assert_eq!(copies.release("pose-then-describe", None), 8);
                for n in 9..11u8 {
                    read(&copies, &identity(n), &object(n, object_bytes), 0, object_bytes as u64);
                }
                assert_eq!(read(&copies, &identity(1), &mine, 0, object_bytes as u64).1, object_bytes as u64, "released: given back for others");
            } else {
                assert_eq!(read_again, object_bytes as u64, "not held: given back, read again");
            }
        }
        // Two recordings held by one holder; one released by its identity: pressure gives back only the released one's blocks.
        let copies = BlockCopies::open(&dir.path().join("by-identity"), settings(most)).unwrap();
        let (first, second) = (object(1, 4 * BLOCK as usize), object(2, 4 * BLOCK as usize));
        read_holding(&copies, &identity(1), &first, 0, first.len() as u64, Some("run"));
        read_holding(&copies, &identity(2), &second, 0, second.len() as u64, Some("run"));
        let holders = &copies.held()["holders"]["run"];
        assert_eq!((holders[identity(1)].as_u64(), holders[identity(2)].as_u64()), (Some(4 * ALLOCATION_BYTES), Some(4 * ALLOCATION_BYTES)));
        assert_eq!(copies.held()["held_identities"][identity(2)], 4 * ALLOCATION_BYTES);
        assert_eq!(copies.release("run", Some(&identity(2))), 4);
        assert_eq!(copies.release("run", Some(&identity(2))), 0, "nothing of it is left to release");
        assert!(copies.held()["holders"]["run"].get(identity(2)).is_none());
        for n in 3..6u8 {
            read(&copies, &identity(n), &object(n, 8 * BLOCK as usize), 0, 8 * BLOCK as u64);
        }
        assert_eq!(read(&copies, &identity(1), &first, 0, first.len() as u64).1, 0, "still held: read from the copies");
        assert_eq!(read(&copies, &identity(2), &second, 0, second.len() as u64).1, second.len() as u64, "released: given back");
        assert_eq!(copies.held()["held_blocks"], 4);

        // Under the floor, held blocks go too: the floor is absolute.
        let low = Arc::new(AtomicU64::new(u64::MAX));
        let seen = low.clone();
        let copies = BlockCopies::open_measuring(&dir.path().join("floor"), Settings { free_bytes_floor: 1 << 30, ..settings(1 << 30) },
            Arc::new(move |_: &Path| Some(seen.load(Ordering::SeqCst)))).unwrap();
        read_holding(&copies, &identity(1), &mine, 0, object_bytes as u64, Some("h"));
        assert_eq!(copies.held()["blocks"], 8);
        low.store(0, Ordering::SeqCst);
        read(&copies, &identity(2), &object(2, 100), 0, 100);
        assert_eq!(copies.held()["blocks"], 0, "under the floor every block goes, held or not");
    }

    /// The floor is the engine's own reserve (its report's `report.keep_free_bytes`) plus `most_bytes`, read from the report, not
    /// copied: blocks are kept while the disk keeps that free, all are given back once it does not, and a reserve the engine raises
    /// is the copies' floor at the next check.
    #[test]
    fn the_copies_never_take_the_free_space_the_engine_keeps() {
        let dir = tempfile::tempdir().unwrap();
        let report = dir.path().join("computer.json");
        let reserve = 1u64 << 30;
        std::fs::write(&report, serde_json::json!({ "report": { "keep_free_bytes": reserve } }).to_string()).unwrap();
        let most = 10 * ALLOCATION_BYTES;
        let free = Arc::new(AtomicU64::new(reserve + most + 64 * ALLOCATION_BYTES));
        let seen = free.clone();
        // An absolute report path is read as it is (joined to the home folder, it stays itself).
        let copies = BlockCopies::open_measuring(&dir.path().join("c"),
            Settings { engine_reports: vec![report.to_string_lossy().into_owned()], free_bytes_floor: 0, ..settings(most) },
            Arc::new(move |_: &Path| Some(seen.load(Ordering::SeqCst)))).unwrap();
        assert_eq!(copies.held()["free_bytes_floor"], reserve + most);
        let mine = object(1, 4 * BLOCK as usize);
        read(&copies, &identity(1), &mine, 0, mine.len() as u64);
        assert_eq!(copies.held()["blocks"], 4, "kept while the disk keeps the engine's reserve and most_bytes free");
        // The disk falls to the engine's reserve, most_bytes under the floor: every block is given back, and nothing new is kept.
        free.store(reserve, Ordering::SeqCst);
        read(&copies, &identity(2), &object(2, 100), 0, 100);
        assert_eq!(copies.held()["blocks"], 0);
        // The engine raises its reserve: the copies' floor follows it.
        free.store(reserve + most + 64 * ALLOCATION_BYTES, Ordering::SeqCst);
        std::fs::write(&report, serde_json::json!({ "report": { "keep_free_bytes": 2 * reserve } }).to_string()).unwrap();
        assert_eq!(copies.held()["free_bytes_floor"], 2 * reserve + most);
        read(&copies, &identity(1), &mine, 0, mine.len() as u64);
        assert_eq!(copies.held()["blocks"], 0, "under the raised reserve nothing is kept");
        // A `*` part reads every folder there, and the largest reserve is the one kept.
        let engines = dir.path().join("engines");
        for (name, reserve) in [("one", 5u64), ("two", 9)] {
            std::fs::create_dir_all(engines.join(name)).unwrap();
            std::fs::write(engines.join(name).join("computer.json"), serde_json::json!({ "report": { "keep_free_bytes": reserve } }).to_string())
                .unwrap();
        }
        assert_eq!(engine_reserve(&[engines.join("*").join("computer.json").to_string_lossy().into_owned()]), Some(9));
        assert_eq!(engine_reserve(&[engines.join("none").join("computer.json").to_string_lossy().into_owned()]), None);
    }

    /// A first read asks for what it asks; a repeat asks for nothing; an overlap asks only for its missing part; a read that does
    /// not touch a block's run asks for its own bytes.
    #[test]
    fn a_read_asks_the_store_only_for_bytes_no_copy_holds() {
        let dir = tempfile::tempdir().unwrap();
        let copies = BlockCopies::open(&dir.path().join("c"), settings(1 << 20)).unwrap();
        let (id, bytes) = (identity(1), object(1, 10 * BLOCK as usize + 7));
        let check = |from: u64, length: u64, store: u64| {
            let (out, fetched) = read(&copies, &id, &bytes, from, length);
            assert_eq!(out, &bytes[from as usize..(from + length) as usize]);
            assert_eq!(fetched, store, "{from}+{length}");
        };
        check(100, 10, 10);
        check(100, 10, 0);
        check(105, 10, 5);
        check(90, 30, 15);
        check(2000, 3000, 3000);
        check(1500, 4000, 500 + 500);
        check(0, bytes.len() as u64, bytes.len() as u64 - 30 - 4000);
        check(0, bytes.len() as u64, 0);
    }

    /// Reads apart in one block are each kept: the block holds every run, and a read that joins two runs asks only for the gap.
    #[test]
    fn a_block_keeps_every_run_read_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let copies = BlockCopies::open(&dir.path().join("c"), settings(1 << 20)).unwrap();
        let (id, bytes) = (identity(2), object(2, BLOCK as usize));
        assert_eq!(read(&copies, &id, &bytes, 0, 10).1, 10);
        assert_eq!(read(&copies, &id, &bytes, 500, 100).1, 100);
        assert_eq!(read(&copies, &id, &bytes, 300, 20).1, 20);
        assert_eq!(read(&copies, &id, &bytes, 520, 50).1, 0);
        assert_eq!(read(&copies, &id, &bytes, 0, 10).1, 0, "every run is kept");
        assert_eq!(read(&copies, &id, &bytes, 5, 600).1, 290 + 180 + 5, "only the gaps between runs are asked");
        assert_eq!(read(&copies, &id, &bytes, 0, BLOCK).1, BLOCK - 605);
        assert_eq!(copies.lock().held.values().next().unwrap().runs, vec![(0, BLOCK)]);
    }

    /// However many blocks are kept, the files in the folder never hold more than `most_bytes`.
    #[test]
    fn the_copies_never_hold_more_than_their_bound() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("c");
        let most = 9 * ALLOCATION_BYTES;
        let copies = BlockCopies::open(&folder, Settings { block_bytes: 3000, ..settings(most) }).unwrap();
        for n in 0..40u8 {
            let bytes = object(n, 7000 + n as usize * 13);
            let id = identity(n);
            let from = (n as u64 * 97) % 3000;
            let (out, _) = read(&copies, &id, &bytes, from, 4000);
            assert_eq!(out, &bytes[from as usize..from as usize + 4000]);
            assert!(on_disk(&folder) <= most, "{} on disk over {most}", on_disk(&folder));
            assert!(copies.lock().bytes <= most);
        }
        assert!(on_disk(&folder) > 0);
        let lowered = BlockCopies::open(&folder, Settings { block_bytes: 3000, ..settings(2 * ALLOCATION_BYTES) }).unwrap();
        assert!(on_disk(&folder) <= 2 * ALLOCATION_BYTES, "a lowered bound is met when the copies open");
        drop(lowered);
    }

    /// Under the free-space floor the copies give back their least recently used blocks before a write, and keep nothing when even
    /// that is not room; a read gives them back when something else filled the disk.
    #[test]
    fn under_the_free_floor_the_copies_give_back_or_keep_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("c");
        // The disk as the copies see it: a room of `room` bytes, less what their files take (a removed file is free again).
        let room = Arc::new(AtomicU64::new(1 << 40));
        let measured = room.clone();
        let copies = BlockCopies::open_measuring(&folder, Settings { free_bytes_floor: 1 << 30, ..settings(1 << 20) },
            Arc::new(move |folder: &Path| Some(measured.load(Ordering::SeqCst).saturating_sub(on_disk(folder))))).unwrap();
        let bytes: Vec<Vec<u8>> = (0..4u8).map(|n| object(n, BLOCK as usize)).collect();
        for n in 0..4u8 {
            assert_eq!(read(&copies, &identity(n), &bytes[n as usize], 0, BLOCK).1, BLOCK);
        }
        assert_eq!(copies.lock().held.len(), 4);
        // Something else filled the disk to 2 files under the floor: the next read gives 2 back, and the new block makes room by
        // letting 1 more go, the least recently used first.
        room.store((1 << 30) + 2 * ALLOCATION_BYTES, Ordering::SeqCst);
        assert_eq!(read(&copies, &identity(9), &object(9, BLOCK as usize), 0, BLOCK).1, BLOCK);
        let held: HashSet<String> = copies.lock().held.keys().map(|key| key.0.clone()).collect();
        assert_eq!(held, [identity(3), identity(9)].into_iter().collect(), "the least recently used went");
        // Far under the floor: nothing can make room, so nothing is kept, and a read gives every copy back.
        room.store(0, Ordering::SeqCst);
        assert_eq!(read(&copies, &identity(8), &object(8, BLOCK as usize), 0, 10).1, 10);
        assert!(copies.lock().held.is_empty());
        assert_eq!(on_disk(&folder), 0);
    }

    /// The folder is the index: a new run finds every copy and answers from it. A file cut short, changed, of another block size, or
    /// a part left behind is removed (a miss), never answered.
    #[test]
    fn a_restart_keeps_the_copies_and_a_torn_or_changed_copy_is_a_miss() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("c");
        let (id, bytes) = (identity(5), object(5, 4 * BLOCK as usize));
        {
            let copies = BlockCopies::open(&folder, settings(1 << 20)).unwrap();
            assert_eq!(read(&copies, &id, &bytes, 0, 4 * BLOCK).1, 4 * BLOCK);
        }
        std::fs::write(folder.join("stray.part"), b"x").unwrap();
        let again = BlockCopies::open(&folder, settings(1 << 20)).unwrap();
        assert!(!folder.join("stray.part").exists());
        assert_eq!(read(&again, &id, &bytes, 10, 3 * BLOCK).1, 0, "a new run answers from the kept copies");
        drop(again);
        let path = |index: u64| folder.join(format!("{}-{BLOCK}-{index}", stem_of(&id).unwrap()));
        let whole = std::fs::read(path(1)).unwrap();
        std::fs::write(path(1), &whole[..whole.len() - 1]).unwrap();
        let mut changed = std::fs::read(path(2)).unwrap();
        *changed.last_mut().unwrap() ^= 1;
        std::fs::write(path(2), changed).unwrap();
        let third = BlockCopies::open(&folder, settings(1 << 20)).unwrap();
        assert!(!path(1).exists(), "a copy cut short is removed when the folder is read");
        let (out, fetched) = read(&third, &id, &bytes, 0, 4 * BLOCK);
        assert_eq!(out, bytes, "a changed copy is never answered");
        assert_eq!(fetched, 2 * BLOCK);
        drop(third);
        let other = BlockCopies::open(&folder, Settings { block_bytes: 2 * BLOCK, ..settings(1 << 20) }).unwrap();
        assert_eq!(on_disk(&folder), 0, "copies of another block size are removed");
        drop(other);
    }

    /// Readers of the same missing blocks at once fetch them once: a second reader waits for the first one's claim.
    #[test]
    fn readers_of_the_same_missing_block_fetch_it_once() {
        let dir = tempfile::tempdir().unwrap();
        let copies = BlockCopies::open(&dir.path().join("c"), settings(1 << 20)).unwrap();
        let (id, bytes) = (identity(6), object(6, 8 * BLOCK as usize));
        let fetched = AtomicU64::new(0);
        std::thread::scope(|threads| {
            for n in 0..32u64 {
                let (copies, id, bytes, fetched) = (&copies, &id, &bytes, &fetched);
                threads.spawn(move || {
                    let from = (n % 4) * 100;
                    let (out, store) = read(copies, id, bytes, from, 6 * BLOCK);
                    assert_eq!(out, &bytes[from as usize..(from + 6 * BLOCK) as usize]);
                    fetched.fetch_add(store, Ordering::SeqCst);
                });
            }
        });
        assert_eq!(fetched.load(Ordering::SeqCst), 6 * BLOCK + 300, "each byte of the union was fetched once");
    }

    #[test]
    fn no_copies_without_a_bound_and_no_folder_that_cannot_be_made() {
        let dir = tempfile::tempdir().unwrap();
        assert!(BlockCopies::open(&dir.path().join("c"), settings(0)).is_none());
        let file = dir.path().join("f");
        std::fs::write(&file, b"x").unwrap();
        assert!(BlockCopies::open(&file.join("c"), settings(1 << 20)).is_none());
        assert!(stem_of("1f:../../x").is_none(), "an identity that is not a digest names no file");
    }
}

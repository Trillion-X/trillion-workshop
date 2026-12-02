// src/account_files/front.rs
//
// Purpose: The Files front road: a byte store range read sent through the person's own Cloudflare Worker (the files-front
// Worker, tools/deploy-the-files-front) instead of straight to the store, so the store's bytes leave it to Cloudflare, which a
// store in the Bandwidth Alliance (Backblaze B2) does not bill. This module is the road's switch: one computer's run takes the
// road when its own state folder holds `files-front.json` (`SWITCH`) naming the Worker's address; `choose` reads it once per
// process at run start (serve/mod.rs `Namespace::open`); `S3Objects` (objects.rs) asks `chosen` on each ranged read.
//
// Non-Negotiable Invariants:
// - Off unless the run's own state folder holds the switch file. The Worker's address is the person's own fact (their Cloudflare
//   account's workers.dev name), so it is never in the shared tool's DATA; a state folder is one computer's runs of one road (the
//   direct road's `~/.local/state/live-namespace/reads`, the engine road's own folder), so a switch reaches one reader only.
// - A switch file that is there but does not read stops the run before it serves: a road the person turned on is never quietly
//   off.
// - No key goes to the Worker. A read through the road is one GET of the Worker with the store URL presigned here
//   (SigV4 query-string authentication, objects.rs `presigned_get`) for at most `url_seconds` (60 at most), and the range
//   as its own unsigned header. The secret stays in the vault: the signature is made from the vault's day key.
// - Only ranged reads take the road. Writes, a HEAD, a listing and a removal still go straight to the store.
// - A road that does not answer never fails a read: a 429, a 5xx, a head that does not come within the call's idle bound, or a
//   connection that fails sends the same range straight to the store, counted by why (`Fallback`). A 401 or 403 is the store
//   refusing the presigned signature and stays the answer: that is a signing fault, which a fallback would hide.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use serde::Deserialize;
use std::{io::Read as _, path::Path, sync::OnceLock};
use url::Url;

/// The switch file's name in a run's state folder.
pub const SWITCH: &str = "files-front.json";

/// The longest a presigned store URL may stay valid: a read is sent at once, so a URL taken from a log or a Worker's memory is
/// useless a minute later.
pub const MOST_URL_SECONDS: u64 = 60;

/// The most bytes a switch file may hold.
const MOST_SWITCH_BYTES: u64 = 4096;

/// The road as a switch file names it.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// The Worker's https address (`https://files-front.<the account's workers.dev subdomain>/`, tools/deploy-the-files-front's
    /// answer).
    pub endpoint: String,
    /// How long a presigned store URL stays valid, 1 up to `MOST_URL_SECONDS`.
    pub url_seconds: u64,
}

impl Config {
    /// The road this config names, or why it cannot be used.
    fn road(&self) -> Result<Road, &'static str> {
        let endpoint = Url::parse(&self.endpoint).map_err(|_| "the files front's endpoint is an https address")?;
        if endpoint.scheme() != "https" || endpoint.host_str().is_none() || !endpoint.username().is_empty() || endpoint.password().is_some()
            || endpoint.query().is_some() || endpoint.fragment().is_some() || endpoint.path() != "/" {
            return Err("the files front's endpoint is an https address with no path, query or user");
        }
        if !(1..=MOST_URL_SECONDS).contains(&self.url_seconds) {
            return Err("a presigned store URL lives 1 up to 60 seconds");
        }
        Ok(Road { endpoint, url_seconds: self.url_seconds })
    }
}

/// Why a ranged read through the Files front was read straight from the store instead (objects.rs `ranged_get`). Counted per
/// process as `namespace.front.fallback.<why>`, which serve-reads answers at `GET <base>usage`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fallback {
    /// The Worker answered 429: Cloudflare's own limit (Workers Free stops at 100,000 requests a day).
    Busy,
    /// The Worker answered a 5xx: it failed, or the store answered it with neither the range nor a refusal.
    Failed,
    /// No answer: the Worker's head did not come within the call's idle bound, or the connection failed.
    NoAnswer,
}

/// Every fallback kind, in the order the counters are kept.
pub const FALLBACKS: [Fallback; 3] = [Fallback::Busy, Fallback::Failed, Fallback::NoAnswer];

impl Fallback {
    /// The counter this kind of fallback adds to.
    pub fn counter(self) -> &'static str {
        match self {
            Self::Busy => "namespace.front.fallback.status_429",
            Self::Failed => "namespace.front.fallback.status_5xx",
            Self::NoAnswer => "namespace.front.fallback.no_answer",
        }
    }
}

/// The road a process's ranged reads take.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Road {
    /// The Worker's address.
    pub endpoint: Url,
    /// How long each presigned store URL stays valid.
    pub url_seconds: u64,
}

/// The road the switch file in `state` names: none when there is no such file, or why the file there cannot be used.
pub fn read_switch(state: &Path) -> Result<Option<Road>, String> {
    let path = state.join(SWITCH);
    let file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(format!("the files front switch {} does not open", path.display())),
    };
    let mut bytes = Vec::new();
    file.take(MOST_SWITCH_BYTES + 1).read_to_end(&mut bytes).map_err(|_| format!("the files front switch {} does not read", path.display()))?;
    if bytes.len() as u64 > MOST_SWITCH_BYTES {
        return Err(format!("the files front switch {} is larger than {MOST_SWITCH_BYTES} bytes", path.display()));
    }
    let config: Config = serde_json::from_slice(&bytes)
        .map_err(|_| format!("the files front switch {} is not {{\"endpoint\": \"https://...\", \"url_seconds\": N}}", path.display()))?;
    config.road().map(Some).map_err(|why| format!("the files front switch {}: {why}", path.display()))
}

static CHOSEN: OnceLock<Option<Road>> = OnceLock::new();

/// Decide this process's road once, from its run's state folder: the Worker when the folder holds the switch, else straight to
/// the store. A second call changes nothing (a run reads its switch once, at its start).
pub fn choose(state: &Path) -> Result<(), String> {
    let road = read_switch(state)?;
    CHOSEN.get_or_init(|| road);
    Ok(())
}

/// The road this process's ranged reads take: the Worker, or none (straight to the store, also when nothing chose).
pub fn chosen() -> Option<&'static Road> {
    CHOSEN.get().and_then(Option::as_ref)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let folder = std::env::temp_dir().join(format!("files-front-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    /// The switch: a folder with no switch file keeps the road off; a folder whose file names the Worker takes it.
    #[test]
    fn only_a_state_folder_holding_the_switch_takes_the_road() {
        let off = folder("off");
        assert_eq!(read_switch(&off).unwrap(), None);
        let on = folder("on");
        std::fs::write(on.join(SWITCH), r#"{"endpoint": "https://files-front.example.workers.dev/", "url_seconds": 60}"#).unwrap();
        let road = read_switch(&on).unwrap().unwrap();
        assert_eq!(road.endpoint.as_str(), "https://files-front.example.workers.dev/");
        assert_eq!(road.url_seconds, 60);
    }

    /// A switch file that is there but cannot be used is refused (the run then does not start), never read as off: an address
    /// that is not a bare https root, a URL that would live past a minute, an unknown field, or a file that is not JSON.
    #[test]
    fn a_switch_that_cannot_be_used_is_refused() {
        let with_user = ["https://someone", "files-front.example.workers.dev/"].join("@");
        let mut bad: Vec<String> = ["http://files-front.example.workers.dev/", "https://files-front.example.workers.dev/x", with_user.as_str(),
            "https://files-front.example.workers.dev/?u=1", "not a url"]
            .iter().map(|endpoint| format!(r#"{{"endpoint": "{endpoint}", "url_seconds": 60}}"#)).collect();
        bad.extend([
            r#"{"endpoint": "https://files-front.example.workers.dev/", "url_seconds": 61}"#.to_owned(),
            r#"{"endpoint": "https://files-front.example.workers.dev/", "url_seconds": 0}"#.to_owned(),
            r#"{"endpoint": "https://files-front.example.workers.dev/", "url_seconds": 60, "reader": "x"}"#.to_owned(),
            "on".to_owned(),
        ]);
        let refused = folder("refused");
        for text in bad {
            std::fs::write(refused.join(SWITCH), &text).unwrap();
            assert!(read_switch(&refused).is_err(), "{text}");
        }
    }
}

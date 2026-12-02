// src/source_identity.rs
//
// Purpose: The identity of the live-namespace source a program is built from, and the refusal of a program that is not built from
// the placed Workshop's source. build.rs computes the identity of the source it builds (`LIVE_NAMESPACE_SOURCE`, kept in the
// program as `BUILT_FROM`); a read path (`serve-reads`) computes the same identity over the Workshop place of this computer
// (its tools/live-namespace; the place is the folder the engine runs Workshop tools from and only the pin owner moves, named by
// `PLACE_FILE`) and refuses to start when the two differ, naming the placed folder to build instead.
//
// Why (Dec 2 2026): Files read 157 GB from the byte store on Nov 29, 146 GB on Dec 1 and 496 GB on Dec 2 by 10 AM CST, which met
// the person's B2 cap at about 9:30 AM. The reader was fixed on Workshop main (293e16a96) and copies kept reading the old way:
// git-archive exports under .git/scratch/<lane>/ and scratch builds of this program (upload-road/target/release, builds kept per
// commit in ~/.local/share/live-namespace/<commit>/). A fix reaches every reader only when every reader is the placed one.
//
// Non-Negotiable Invariants:
// - The identity is BLAKE3 (content_crypto) over the files that make the program, in one order: Cargo.toml, Cargo.lock, build.rs,
//   mcp-tools.json and settings.json of the tool folder, then every .rs, .json, .toml and .lock file under src/ and content-crypto/
//   (sorted by their path with `/`), each as its path, a 0 byte, its length (8 bytes, little end first) and its bytes. A folder
//   named `target` and any name that starts with `.` are skipped (builds, and the `._` files this Mac leaves beside copies).
// - build.rs and the program compute it with this one file (`#[path]` in build.rs), so the two can never count differently.
// - The place is not read from the environment or an argument: a caller can not name another place to pass the check.
// - A placed folder that is missing or unreadable refuses too: there is then nothing a program could be checked against.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use std::path::{Path, PathBuf};

/// The files of the tool folder itself that make the program (the rest are under `TREES`).
const TOP_FILES: [&str; 5] = ["Cargo.toml", "Cargo.lock", "build.rs", "mcp-tools.json", "settings.json"];
/// The folders whose source files make the program.
const TREES: [&str; 2] = ["src", "content-crypto"];
/// The kinds of file under `TREES` that make the program (code, its included settings, its manifests).
const KINDS: [&str; 4] = ["rs", "json", "toml", "lock"];

/// Every file of `tool` (a live-namespace tool folder) that makes the program, as (path with `/`, full path), in identity order.
fn source_files(tool: &Path) -> std::io::Result<Vec<(String, PathBuf)>> {
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for top in TOP_FILES {
        let path = tool.join(top);
        if path.is_file() {
            files.push((top.to_owned(), path));
        }
    }
    let mut trees: Vec<(String, PathBuf)> = Vec::new();
    for tree in TREES {
        let mut folders = vec![(tree.to_owned(), tool.join(tree))];
        while let Some((named, folder)) = folders.pop() {
            for entry in std::fs::read_dir(&folder)? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || name == "target" {
                    continue;
                }
                let kind = entry.file_type()?;
                let path = format!("{named}/{name}");
                if kind.is_dir() {
                    folders.push((path, entry.path()));
                } else if kind.is_file() && name.rsplit_once('.').is_some_and(|(_, extension)| KINDS.contains(&extension)) {
                    trees.push((path, entry.path()));
                }
            }
        }
    }
    trees.sort();
    files.extend(trees);
    Ok(files)
}

/// The source identity of the tool folder `tool`: 64 hex digits of BLAKE3, and every file it read (build.rs reruns on them).
pub fn of(tool: &Path) -> std::io::Result<(String, Vec<PathBuf>)> {
    let files = source_files(tool)?;
    let mut hasher = content_crypto::StreamingHasher::new();
    for (named, path) in &files {
        let bytes = std::fs::read(path)?;
        hasher.update(named.as_bytes());
        hasher.update(&[0]);
        hasher.update(&(bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    let identity = hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
    Ok((identity, files.into_iter().map(|(_, path)| path).collect()))
}

/// Where the placed source is built on this computer, under the home folder: the one build a Files reader runs
/// (do-work/files-stream.mjs `placedProgram` names the same program).
pub const PLACED_BUILD: &str = ".local/share/live-namespace/placed";
/// The placed program, under the home folder.
pub const PLACED_PROGRAM: &str = "~/.local/share/live-namespace/placed/release/live-namespace";

/// The file, under the home folder, that names this computer's Workshop place: one line, the place's absolute folder, written by
/// the pin owner where it places the Workshop (do-work/the-placed-copy.mjs `placeFile` reads the same file). The place is the
/// computer's fact, so no shared tool names it.
pub const PLACE_FILE: &str = ".config/workshop/place";

/// The live-namespace tool folder of the Workshop place of this computer, None when the computer names no place.
pub fn placed_tool() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let named = std::fs::read_to_string(home.join(PLACE_FILE)).ok()?;
    let place = PathBuf::from(named.trim());
    place.is_absolute().then(|| place.join("tools/live-namespace"))
}

/// Refused, in words that name the folder to build, unless `built_from` is the source identity of the tool folder `place`.
pub fn refuse_unless_placed(built_from: &str, place: Option<&Path>) -> Result<(), String> {
    let Some(place) = place else {
        return Err(format!("Refused: this computer names no Workshop place (~/{PLACE_FILE} holds its absolute folder, written by the pin owner); a Files reader runs only as the placed Workshop's program"));
    };
    let placed = of(place).map_err(|error| {
        format!("Refused: the Workshop place's live-namespace source ({}) could not be read ({error}); a Files reader runs only as the placed Workshop's program", place.display())
    })?;
    if placed.0 == built_from {
        return Ok(());
    }
    Err(format!(
        "Refused: a copy of the Files reader never runs. This program is built from live-namespace source {}, and the placed Workshop's source ({}) is {}. Run the placed program, {PLACED_PROGRAM} under the home folder, built from the placed source with cargo build --release --manifest-path {}/Cargo.toml --target-dir ~/{PLACED_BUILD}; a fix reaches the readers only through the place, which the pin owner moves.",
        &built_from[..built_from.len().min(16)],
        place.display(),
        &placed.0[..16],
        place.display(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A made-up tool folder: a manifest, a source file, a build and a `._` copy the identity must skip.
    fn tool() -> tempfile::TempDir {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("Cargo.toml"), "[package]\n").unwrap();
        std::fs::create_dir_all(folder.path().join("src/serve")).unwrap();
        std::fs::create_dir_all(folder.path().join("src/target")).unwrap();
        std::fs::create_dir_all(folder.path().join("content-crypto/src")).unwrap();
        std::fs::write(folder.path().join("src/serve/reads.rs"), "fn reads() {}\n").unwrap();
        std::fs::write(folder.path().join("src/serve/reads.json"), "{}\n").unwrap();
        std::fs::write(folder.path().join("content-crypto/src/lib.rs"), "pub fn hash() {}\n").unwrap();
        folder
    }

    #[test]
    fn the_identity_is_the_source_and_only_the_source() {
        let folder = tool();
        let (first, read) = of(folder.path()).unwrap();
        assert_eq!(first.len(), 64);
        assert_eq!(read.len(), 4, "Cargo.toml, the two source files and content-crypto's");
        // Builds, `._` copies, dot files and files that do not make the program change nothing.
        std::fs::write(folder.path().join("src/target/built.rs"), "x").unwrap();
        std::fs::write(folder.path().join("src/serve/._reads.rs"), "x").unwrap();
        std::fs::write(folder.path().join("src/serve/reads.rs.orig"), "x").unwrap();
        std::fs::write(folder.path().join("src/README.md"), "x").unwrap();
        assert_eq!(of(folder.path()).unwrap().0, first);
        // One byte of a source file, a new source file, or a moved one changes it.
        std::fs::write(folder.path().join("src/serve/reads.rs"), "fn reads() { }\n").unwrap();
        let changed = of(folder.path()).unwrap().0;
        assert_ne!(changed, first);
        std::fs::write(folder.path().join("src/serve/more.rs"), "").unwrap();
        assert_ne!(of(folder.path()).unwrap().0, changed);
    }

    #[test]
    fn only_a_program_built_from_the_placed_source_serves_reads() {
        let folder = tool();
        let placed = of(folder.path()).unwrap().0;
        assert_eq!(refuse_unless_placed(&placed, Some(folder.path())), Ok(()));
        let copy = refuse_unless_placed(&"0".repeat(64), Some(folder.path())).unwrap_err();
        assert!(copy.contains("a copy of the Files reader never runs"), "{copy}");
        assert!(copy.contains(&placed[..16]) && copy.contains(&folder.path().display().to_string()), "{copy}");
        assert!(copy.contains(PLACED_PROGRAM), "{copy}");
        let missing = refuse_unless_placed(&placed, Some(&folder.path().join("nowhere"))).unwrap_err();
        assert!(missing.contains("could not be read"), "{missing}");
        assert!(refuse_unless_placed(&placed, None).is_err());
    }

    #[test]
    fn this_program_names_the_source_it_is_built_from() {
        assert_eq!(crate::BUILT_FROM.len(), 64);
        assert_eq!(crate::BUILT_FROM, of(Path::new(env!("CARGO_MANIFEST_DIR"))).unwrap().0, "build.rs and the program count the same files");
    }
}

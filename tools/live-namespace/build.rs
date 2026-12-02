// build.rs
//
// Purpose: Keep in the program the identity of the live-namespace source it is built from (`LIVE_NAMESPACE_SOURCE`, read as
// `live_namespace::BUILT_FROM`), computed by the same file the program uses to check the placed source (src/source_identity.rs),
// so `serve-reads` can refuse to start when it is a copy (built from any source but the placed Workshop's).
//
// Non-Negotiable Invariants:
// - The build reruns when any file of the identity changes, and when a file is added to src/ or content-crypto/.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

// The program's own checks (the place, the refusal) are not used by the build.
#[allow(dead_code)]
#[path = "src/source_identity.rs"]
mod source_identity;

fn main() {
    let tool = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("cargo names the manifest folder"));
    let (identity, files) = source_identity::of(&tool).expect("every source file of live-namespace can be read");
    println!("cargo:rustc-env=LIVE_NAMESPACE_SOURCE={identity}");
    for file in files {
        println!("cargo:rerun-if-changed={}", file.display());
    }
    for tree in ["src", "content-crypto"] {
        println!("cargo:rerun-if-changed={}", tool.join(tree).display());
    }
}

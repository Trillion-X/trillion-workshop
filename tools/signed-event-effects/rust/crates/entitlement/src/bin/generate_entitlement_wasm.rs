use std::env;
use std::path::PathBuf;

use entitlement::{
    workspace_root_from_entitlement_manifest, write_generated_entitlement_wasm_crate,
};

fn main() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let workspace_root = env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| workspace_root_from_entitlement_manifest(&manifest_dir));

    write_generated_entitlement_wasm_crate(&workspace_root)
        .expect("generate entitlement-wasm crate");
}

//! Release builds embed `web/mic/dist` and `web/app/dist` (`src/assets.rs`).
//! rust-embed cannot tell Cargo about them, so a release binary built before
//! `pnpm build` would keep serving an old (or no) UI. Debug builds read the
//! folders from disk at request time and need no rebuild.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        // A missing folder makes Cargo rerun this script on every build,
        // which is what we want until the web build exists.
        println!("cargo:rerun-if-changed=../../web/mic/dist");
        println!("cargo:rerun-if-changed=../../web/app/dist");
    }
}

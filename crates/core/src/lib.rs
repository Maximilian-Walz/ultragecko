//! Shared ultragecko logic. Must stay free of I/O and OS dependencies so it
//! compiles to wasm32-unknown-unknown for the phone microphone page.

pub mod pitch;
pub mod scoring;
pub mod song;

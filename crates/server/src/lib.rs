//! Library side of the `ultragecko` server: the song library index and its
//! HTTP API. The binary (`src/main.rs`) adds the phone-mic relay, UI serving
//! and the CLI.
//!
//! - [`library`]: scans song folders into a SQLite index (incremental,
//!   parallel) and answers queries.
//! - [`api`]: the `/api/v1` HTTP routes; [`api::types`] holds every request
//!   and response type (see `docs/library-api.md`).
//! - [`library_host`]: the active library (saved per device, switchable at
//!   runtime) and `/api/v1/library`.
//! - [`data_dir`]: the per-user data directory and the one-time migration.
//! - [`settings`]: `/api/v1/settings`, the game UI's persisted settings.
//! - [`highscores`]: `/api/v1/highscores`, per-song highscores.
//! - [`consolidate`]: `ultragecko library plan|apply`, merging song libraries.
//! - [`gecko`]: how a player looks, passed between phones and game UI.
//! - [`queue`]: the party song queue (`/api/v1/queue` for the game UI,
//!   `/guest/v1` for phones on the LAN).

pub mod api;
pub mod consolidate;
pub mod data_dir;
pub mod fsutil;
pub mod gecko;
pub mod highscores;
pub mod library;
pub mod library_host;
pub mod queue;
pub mod settings;

//! Buffaflow as one binary: the Rust core on a SQLite file, the CLI, the HTTP and Connect API, and host steps over
//! HTTP. No node's real work is in here: every step that isn't a flow node goes to the host at a URL.
pub mod app;
pub mod host;
pub mod host_check;
pub mod http;
pub mod print;
pub mod replay;
pub mod sqlite;
pub mod util;
pub mod wire;

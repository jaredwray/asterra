//! The rules of the Asterra app that do not need a webview.
//!
//! The Tauri crate (`asterra-client`) is a thin adapter. Each decision that a test can check lives here: the
//! origin rules, the check of `/.well-known/asterra`, the workspace store, the bridge guard, the limits of
//! `notify`, the deep link paths, the navigation rules, the lock, the badge, the workspace rail, the update rules, the
//! choice and the key of offline mode, and the rule of the "Cannot reach" screen. Functions take
//! the time as an argument, so the tests control the clock.

pub mod badge;
pub mod bridge;
pub mod deeplink;
#[cfg(feature = "fetch")]
pub mod fetch;
pub mod lock;
pub mod nav;
pub mod notify;
pub mod offline;
pub mod origin;
pub mod rail;
pub mod random;
pub mod reach;
pub mod store;
pub mod update;
pub mod well_known;

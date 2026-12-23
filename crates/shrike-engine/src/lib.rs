#![forbid(unsafe_code)]
//! Command dispatch shared by the binary and tests.

mod analyze;
mod cache;
mod cleanloop;
mod cleanup;
mod coverage;
mod dispatch;
mod edits;
mod evict;
mod git;
mod inputs;
mod manifests;
mod optin;
mod payloads;
mod snapshot;
mod verify;

pub use crate::dispatch::{DispatchResult, dispatch, write_response};

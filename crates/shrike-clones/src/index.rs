//! Rolling-hash window index.
//!
//! Hashes only narrow the candidate set. Every match is verified by comparing
//! the token slices, so a hash collision can never create a clone.

use rayon::prelude::*;
use shrike_core::{FastMap, fast_map};

const BASE: u64 = 0x9e37_79b9_7f4a_7c15;

#[must_use]
pub(crate) fn token_hash(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100_0000_01b3);
    }
    hash
}

/// Hash every window of `window` interned tokens using a polynomial rolling hash.
#[must_use]
pub(crate) fn window_hashes_u32(tokens: &[u32], id_hashes: &[u64], window: usize) -> Vec<u64> {
    if window == 0 || tokens.len() < window {
        return Vec::new();
    }
    let mut power: u64 = 1;
    for _ in 0..window {
        power = power.wrapping_mul(BASE);
    }
    let mut hashes = Vec::with_capacity(tokens.len() - window + 1);
    let mut current: u64 = 0;
    for &id in &tokens[..window] {
        current = current
            .wrapping_mul(BASE)
            .wrapping_add(id_hashes[id as usize]);
    }
    hashes.push(current);
    for index in window..tokens.len() {
        let outgoing = id_hashes[tokens[index - window] as usize];
        current = current
            .wrapping_mul(BASE)
            .wrapping_add(id_hashes[tokens[index] as usize])
            .wrapping_sub(outgoing.wrapping_mul(power));
        hashes.push(current);
    }
    hashes
}

/// Build candidate window buckets (only buckets with >= 2 occurrences).
///
/// Occurrences within each bucket are strictly ordered by `(file, start)`
/// because streams and windows are scanned monotonically.
#[must_use]
pub(crate) fn build_buckets(
    streams: &[&[u32]],
    id_hashes: &[u64],
    window: usize,
) -> Vec<Vec<(usize, usize)>> {
    let per_file_hashes: Vec<Vec<u64>> = streams
        .par_iter()
        .map(|tokens| window_hashes_u32(tokens, id_hashes, window))
        .collect();
    let total_windows: usize = per_file_hashes.iter().map(Vec::len).sum();
    let mut index: FastMap<u64, Vec<(usize, usize)>> = if total_windows > 0 {
        shrike_core::fast_map_with_capacity(total_windows)
    } else {
        fast_map()
    };
    for (file, hashes) in per_file_hashes.iter().enumerate() {
        for (start, &hash) in hashes.iter().enumerate() {
            index.entry(hash).or_default().push((file, start));
        }
    }
    index
        .into_values()
        .filter(|occurrences| occurrences.len() >= 2)
        .collect()
}

//! Rolling-hash window index.
//!
//! Hashes only narrow the candidate set. Every match is verified by comparing
//! the token slices, so a hash collision can never create a clone.

use std::collections::BTreeMap;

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

/// Hash every window of `window` tokens using a polynomial rolling hash.
#[must_use]
pub(crate) fn window_hashes(tokens: &[String], window: usize) -> Vec<u64> {
    if window == 0 || tokens.len() < window {
        return Vec::new();
    }
    let mut power: u64 = 1;
    for _ in 0..window {
        power = power.wrapping_mul(BASE);
    }
    let mut hashes = Vec::with_capacity(tokens.len() - window + 1);
    let mut current: u64 = 0;
    for token in &tokens[..window] {
        current = current.wrapping_mul(BASE).wrapping_add(token_hash(token));
    }
    hashes.push(current);
    for index in window..tokens.len() {
        let outgoing = token_hash(&tokens[index - window]);
        current = current
            .wrapping_mul(BASE)
            .wrapping_add(token_hash(&tokens[index]))
            .wrapping_sub(outgoing.wrapping_mul(power));
        hashes.push(current);
    }
    hashes
}

/// Build the window index. `file` is the index into the caller's file list.
#[must_use]
pub(crate) fn build(tokens: &[Vec<String>], window: usize) -> BTreeMap<u64, Vec<(usize, usize)>> {
    let mut index: BTreeMap<u64, Vec<(usize, usize)>> = BTreeMap::new();
    for (file, stream) in tokens.iter().enumerate() {
        for (start, hash) in window_hashes(stream, window).into_iter().enumerate() {
            index.entry(hash).or_default().push((file, start));
        }
    }
    for occurrences in index.values_mut() {
        occurrences.sort_unstable();
    }
    index
}
